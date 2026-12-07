import { PrismaClient } from '@prisma/client';
import { Server, Socket } from 'socket.io';
import { Card } from '../game-engine/card';
import { compareBlackjackHands, createBlackjackDeck, evaluateBlackjackHand, shouldAutoStand } from '../game-engine/blackjack';

const prisma = new PrismaClient();
const TURN_MS = 30_000;
const DEFAULT_BET = 1000;

type SocketUser = { id: string; username: string };
type RoomAck = (response: { ok: boolean; roomId?: string; error?: string }) => void;

interface BlackjackPlayer {
  id: string;
  username: string;
  isBot: boolean;
  cards: Card[];
  stood: boolean;
}

interface BlackjackResult {
  userId: string;
  username: string;
  outcome: 'WIN' | 'LOSE' | 'PUSH';
  coinChange: number;
  handLabel: string;
  dealerLabel: string;
  newBalance: number | null;
}

export interface BlackjackRoom {
  id: string;
  hostId: string;
  bet: number;
  status: 'WAITING' | 'PLAYING' | 'FINISHED';
  players: BlackjackPlayer[];
  deck: Card[];
  turnIndex: number;
  turnEndsAt: number | null;
  results: BlackjackResult[];
  isSettling: boolean;
}

export const blackjackRooms = new Map<string, BlackjackRoom>();
const timers = new Map<string, NodeJS.Timeout>();

export const getBlackjackLobbyRooms = () => Array.from(blackjackRooms.values()).map(room => ({
  id: room.id,
  playersCount: room.players.length,
  status: room.status,
  bet: room.bet,
  hostName: room.players[0]?.username || 'Nhà cái',
  gameMode: 'blackjack' as const
}));

interface BlackjackHandlerDependencies {
  io: Server;
  socket: Socket;
  getUser: () => SocketUser | null;
  getWalletBalance: (userId: string) => Promise<number>;
  broadcastLobbyRooms: () => void;
  leaveOtherRooms: (userId: string) => void;
  leaveSocketGameRooms: () => void;
}

export const registerBlackjackSocketHandlers = ({
  io,
  socket,
  getUser,
  getWalletBalance,
  broadcastLobbyRooms,
  leaveOtherRooms,
  leaveSocketGameRooms
}: BlackjackHandlerDependencies) => {
  let lastActionAt = 0;
  const reject = (ack: RoomAck | undefined, error: string) => {
    if (ack) ack({ ok: false, error });
    else socket.emit('blackjack:error', error);
  };

  const clearTimer = (roomId: string) => {
    const timer = timers.get(roomId);
    if (timer) clearTimeout(timer);
    timers.delete(roomId);
  };

  const publicState = (room: BlackjackRoom, viewerId?: string) => ({
    id: room.id,
    gameMode: 'blackjack',
    hostId: room.hostId,
    dealerId: room.hostId,
    bet: room.bet,
    status: room.status,
    turnIndex: room.turnIndex,
    turnEndsAt: room.turnEndsAt,
    serverNow: Date.now(),
    isSettling: room.isSettling,
    results: room.results,
    players: room.players.map((player, index) => {
      const revealAll = room.status === 'FINISHED';
      const isViewer = player.id === viewerId;
      const visibleCards = revealAll || isViewer
        ? player.cards
        : player.cards.map((card, cardIndex) => (index === 0 && cardIndex === 0 ? card : null));
      return {
        id: player.id,
        username: player.username,
        isBot: player.isBot,
        stood: player.stood,
        cardCount: player.cards.length,
        cards: visibleCards,
        hand: revealAll || isViewer ? evaluateBlackjackHand(player.cards) : null
      };
    })
  });

  const emitState = (room: BlackjackRoom, event = 'blackjack:update') => {
    const socketIds = io.sockets.adapter.rooms.get(room.id);
    if (!socketIds) return;
    for (const socketId of socketIds) {
      const target = io.sockets.sockets.get(socketId);
      if (!target) continue;
      const viewer = (target.data as { user?: SocketUser }).user;
      target.emit(event, publicState(room, viewer?.id));
    }
  };

  const updateWallet = async (userId: string, amount: number, reason: string) => {
    const wallet = await prisma.wallet.upsert({
      where: { userId },
      update: {},
      create: { userId, balance: 10000 }
    });
    const updated = await prisma.wallet.update({
      where: { id: wallet.id },
      data: { balance: { increment: BigInt(amount) } }
    });
    await prisma.walletTransaction.create({
      data: { walletId: wallet.id, amount: BigInt(amount), reason }
    });
    return Number(updated.balance);
  };

  const finishGame = async (room: BlackjackRoom) => {
    if (room.status !== 'PLAYING') return;
    clearTimer(room.id);
    room.status = 'FINISHED';
    room.turnIndex = -1;
    room.turnEndsAt = null;
    room.isSettling = true;
    emitState(room);

    const dealer = room.players[0];
    const pending: Array<Omit<BlackjackResult, 'newBalance'>> = [];
    let dealerChange = 0;
    for (let index = 1; index < room.players.length; index++) {
      const player = room.players[index];
      const comparison = compareBlackjackHands(player.cards, dealer.cards);
      // Bots keep the table playable but never mint or burn real wallet coins.
      const coinChange = player.isBot ? 0 : comparison * room.bet;
      dealerChange -= coinChange;
      pending.push({
        userId: player.id,
        username: player.username,
        outcome: comparison > 0 ? 'WIN' : comparison < 0 ? 'LOSE' : 'PUSH',
        coinChange,
        handLabel: evaluateBlackjackHand(player.cards).label,
        dealerLabel: evaluateBlackjackHand(dealer.cards).label
      });
    }

    const results: BlackjackResult[] = [];
    for (const result of pending) {
      const player = room.players.find(candidate => candidate.id === result.userId);
      let newBalance: number | null = null;
      if (player && !player.isBot && result.coinChange !== 0) {
        try {
          newBalance = await updateWallet(player.id, result.coinChange, result.coinChange > 0 ? 'BLACKJACK_WIN' : 'BLACKJACK_LOSS');
        } catch (error) {
          console.error('Blackjack player settlement error:', error);
        }
      }
      results.push({ ...result, newBalance });
    }

    let dealerBalance: number | null = null;
    if (!dealer.isBot && dealerChange !== 0) {
      try {
        dealerBalance = await updateWallet(dealer.id, dealerChange, dealerChange > 0 ? 'BLACKJACK_DEALER_WIN' : 'BLACKJACK_DEALER_LOSS');
      } catch (error) {
        console.error('Blackjack dealer settlement error:', error);
      }
    }
    results.unshift({
      userId: dealer.id,
      username: dealer.username,
      outcome: dealerChange > 0 ? 'WIN' : dealerChange < 0 ? 'LOSE' : 'PUSH',
      coinChange: dealerChange,
      handLabel: evaluateBlackjackHand(dealer.cards).label,
      dealerLabel: evaluateBlackjackHand(dealer.cards).label,
      newBalance: dealerBalance
    });

    room.results = results;
    room.isSettling = false;
    emitState(room);
    broadcastLobbyRooms();
  };

  const unresolvedOrder = (room: BlackjackRoom) => {
    const order = [...Array(room.players.length - 1)].map((_, index) => index + 1);
    order.push(0);
    return order.filter(index => !room.players[index].stood && !shouldAutoStand(room.players[index].cards));
  };

  const scheduleBot = (room: BlackjackRoom) => {
    const player = room.players[room.turnIndex];
    if (!player?.isBot || room.status !== 'PLAYING') return;
    setTimeout(() => {
      const current = blackjackRooms.get(room.id);
      if (!current || current.status !== 'PLAYING' || current.players[current.turnIndex]?.id !== player.id) return;
      const hand = evaluateBlackjackHand(player.cards);
      if (hand.kind === 'NORMAL' && hand.score < 16 && player.cards.length < 5) player.cards.push(current.deck.pop()!);
      else player.stood = true;
      if (shouldAutoStand(player.cards)) player.stood = true;
      if (player.stood) advanceTurn(current);
      else {
        scheduleTimer(current);
        emitState(current);
        scheduleBot(current);
      }
    }, 900);
  };

  const scheduleTimer = (room: BlackjackRoom) => {
    clearTimer(room.id);
    if (room.status !== 'PLAYING' || room.turnIndex < 0) return;
    const expectedId = room.players[room.turnIndex]?.id;
    room.turnEndsAt = Date.now() + TURN_MS;
    const timer = setTimeout(() => {
      const current = blackjackRooms.get(room.id);
      if (!current || current.status !== 'PLAYING' || current.players[current.turnIndex]?.id !== expectedId) return;
      current.players[current.turnIndex].stood = true;
      advanceTurn(current);
    }, TURN_MS);
    timers.set(room.id, timer);
  };

  function advanceTurn(room: BlackjackRoom) {
    const order = unresolvedOrder(room);
    if (order.length === 0) {
      void finishGame(room);
      return;
    }
    const fullOrder = [...Array(room.players.length - 1)].map((_, index) => index + 1).concat(0);
    const currentPosition = fullOrder.indexOf(room.turnIndex);
    const next = fullOrder.slice(currentPosition + 1).concat(fullOrder.slice(0, currentPosition + 1))
      .find(index => order.includes(index));
    room.turnIndex = next ?? order[0];
    scheduleTimer(room);
    emitState(room);
    scheduleBot(room);
  }

  const removePlayer = (userId: string, roomId?: string) => {
    for (const [id, room] of blackjackRooms) {
      if (roomId && id !== roomId) continue;
      const index = room.players.findIndex(player => player.id === userId);
      if (index < 0) continue;
      if (index === 0) {
        clearTimer(id);
        blackjackRooms.delete(id);
        io.to(id).emit('blackjack:cancelled', { reason: 'Nhà cái đã rời bàn.' });
      } else if (room.status === 'WAITING') {
        room.players.splice(index, 1);
        emitState(room, 'blackjack:room');
      } else {
        room.players[index].stood = true;
        if (room.turnIndex === index) advanceTurn(room);
      }
      broadcastLobbyRooms();
    }
  };

  socket.on('blackjack:create', async (data: { bet?: number }, ack?: RoomAck) => {
    const user = getUser();
    if (!user) return reject(ack, 'Bạn cần đăng nhập lại.');
    const bet = data?.bet ?? DEFAULT_BET;
    if (!Number.isSafeInteger(bet) || bet <= 0) return reject(ack, 'Mức cược không hợp lệ.');
    if (await getWalletBalance(user.id) < bet) return reject(ack, 'Số dư không đủ để tạo bàn.');
    leaveOtherRooms(user.id);
    removePlayer(user.id);
    leaveSocketGameRooms();
    let roomId = '';
    do roomId = `BJ${Math.floor(1000 + Math.random() * 9000)}`; while (blackjackRooms.has(roomId));
    const room: BlackjackRoom = {
      id: roomId,
      hostId: user.id,
      bet,
      status: 'WAITING',
      players: [{ ...user, isBot: false, cards: [], stood: false }],
      deck: [],
      turnIndex: -1,
      turnEndsAt: null,
      results: [],
      isSettling: false
    };
    blackjackRooms.set(roomId, room);
    socket.join(roomId);
    ack?.({ ok: true, roomId });
    emitState(room, 'blackjack:room');
    broadcastLobbyRooms();
  });

  socket.on('blackjack:join', async (data: { roomId?: string }, ack?: RoomAck) => {
    const user = getUser();
    const room = blackjackRooms.get(String(data?.roomId || ''));
    if (!user) return reject(ack, 'Bạn cần đăng nhập lại.');
    if (!room) return reject(ack, 'Bàn Xì Dách không tồn tại.');
    const existing = room.players.some(player => player.id === user.id);
    if (!existing && (room.status !== 'WAITING' || room.players.length >= 4)) return reject(ack, 'Bàn đã bắt đầu hoặc đã đầy.');
    if (!existing && await getWalletBalance(user.id) < room.bet) return reject(ack, 'Số dư không đủ để vào bàn.');
    if (!existing) {
      leaveOtherRooms(user.id);
      removePlayer(user.id);
      leaveSocketGameRooms();
      room.players.push({ ...user, isBot: false, cards: [], stood: false });
    }
    socket.join(room.id);
    ack?.({ ok: true, roomId: room.id });
    emitState(room, room.status === 'WAITING' ? 'blackjack:room' : 'blackjack:update');
    broadcastLobbyRooms();
  });

  socket.on('blackjack:add_bot', (data: { roomId?: string }, ack?: RoomAck) => {
    const user = getUser();
    const room = blackjackRooms.get(String(data?.roomId || ''));
    if (!user || !room || room.hostId !== user.id) return reject(ack, 'Chỉ chủ phòng mới được thêm Bot.');
    if (room.status !== 'WAITING' || room.players.length >= 4) return reject(ack, 'Không thể thêm Bot lúc này.');
    const botNumber = room.players.filter(player => player.isBot).length + 1;
    room.players.push({ id: `bj-bot-${room.id}-${botNumber}`, username: `Bot ${botNumber}`, isBot: true, cards: [], stood: false });
    ack?.({ ok: true, roomId: room.id });
    emitState(room, 'blackjack:room');
    broadcastLobbyRooms();
  });

  socket.on('blackjack:start', async (data: { roomId?: string }, ack?: RoomAck) => {
    const user = getUser();
    const room = blackjackRooms.get(String(data?.roomId || ''));
    if (!user || !room || room.hostId !== user.id) return reject(ack, 'Chỉ nhà cái mới được bắt đầu.');
    if (room.status === 'PLAYING' || room.isSettling) return reject(ack, 'Ván hiện tại chưa kết thúc.');
    if (room.players.length < 2) return reject(ack, 'Cần ít nhất 2 người chơi.');
    const realOpponents = room.players.slice(1).filter(player => !player.isBot).length;
    const dealerRequired = room.bet * realOpponents;
    if (await getWalletBalance(user.id) < dealerRequired) return reject(ack, `Nhà cái cần ít nhất ${dealerRequired.toLocaleString()} Xu.`);
    for (const player of room.players.filter(player => !player.isBot)) {
      if (await getWalletBalance(player.id) < room.bet) return reject(ack, `${player.username} không đủ tiền cược.`);
    }
    const latestRoom = blackjackRooms.get(room.id);
    if (!latestRoom || latestRoom.status === 'PLAYING' || latestRoom.isSettling) return reject(ack, 'Ván hiện tại đã được bắt đầu.');
    room.deck = createBlackjackDeck();
    room.results = [];
    room.status = 'PLAYING';
    room.players.forEach(player => { player.cards = [room.deck.pop()!, room.deck.pop()!]; player.stood = shouldAutoStand(player.cards); });
    room.turnIndex = 0;
    ack?.({ ok: true, roomId: room.id });
    advanceTurn(room);
    broadcastLobbyRooms();
  });

  socket.on('blackjack:draw', (data: { roomId?: string }, ack?: RoomAck) => {
    const now = Date.now();
    if (now - lastActionAt < 220) return reject(ack, 'Thao tác quá nhanh.');
    lastActionAt = now;
    const user = getUser();
    const room = blackjackRooms.get(String(data?.roomId || ''));
    const index = user ? room?.players.findIndex(player => player.id === user.id) ?? -1 : -1;
    if (!room || index < 0 || room.turnIndex !== index || room.status !== 'PLAYING') return reject(ack, 'Chưa tới lượt của bạn.');
    room.players[index].cards.push(room.deck.pop()!);
    if (shouldAutoStand(room.players[index].cards)) room.players[index].stood = true;
    ack?.({ ok: true, roomId: room.id });
    if (room.players[index].stood) advanceTurn(room);
    else { scheduleTimer(room); emitState(room); }
  });

  socket.on('blackjack:stand', (data: { roomId?: string }, ack?: RoomAck) => {
    const now = Date.now();
    if (now - lastActionAt < 220) return reject(ack, 'Thao tác quá nhanh.');
    lastActionAt = now;
    const user = getUser();
    const room = blackjackRooms.get(String(data?.roomId || ''));
    const index = user ? room?.players.findIndex(player => player.id === user.id) ?? -1 : -1;
    if (!room || index < 0 || room.turnIndex !== index || room.status !== 'PLAYING') return reject(ack, 'Chưa tới lượt của bạn.');
    if (index === 0) {
      const dealerHand = evaluateBlackjackHand(room.players[index].cards);
      if (dealerHand.kind === 'NORMAL' && dealerHand.score < 15) return reject(ack, 'Nhà cái phải rút đủ ít nhất 15 điểm.');
    }
    room.players[index].stood = true;
    ack?.({ ok: true, roomId: room.id });
    advanceTurn(room);
  });

  socket.on('blackjack:leave', (data: { roomId?: string }, ack?: RoomAck) => {
    const user = getUser();
    if (user) removePlayer(user.id, String(data?.roomId || ''));
    socket.leave(String(data?.roomId || ''));
    ack?.({ ok: true, roomId: String(data?.roomId || '') });
  });

  socket.on('blackjack:chat', (data: { roomId?: string; message?: string }) => {
    const user = getUser();
    const room = blackjackRooms.get(String(data?.roomId || ''));
    const message = String(data?.message || '').replace(/\s+/g, ' ').trim().slice(0, 160);
    if (!user || !room || !message || !room.players.some(player => player.id === user.id)) return;
    io.to(room.id).emit('blackjack:chat', { id: `${Date.now()}-${socket.id}`, userId: user.id, username: user.username, message, sentAt: Date.now() });
  });

  socket.on('disconnect', () => {
    const user = getUser();
    if (user) removePlayer(user.id);
  });
};
