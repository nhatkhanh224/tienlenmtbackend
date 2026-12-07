import { Card, Suit } from './card';

export type BlackjackHandKind = 'XI_BAN' | 'XI_DACH' | 'NGU_LINH' | 'NORMAL' | 'BUST';

export interface BlackjackHandValue {
  score: number;
  kind: BlackjackHandKind;
  label: string;
  strength: number;
}

const cardPoint = (card: Card) => {
  if (card.value === 14) return 11; // A
  if (card.value === 15) return 2; // 2
  if (card.value >= 11 && card.value <= 13) return 10;
  return card.value;
};

export const createBlackjackDeck = (): Card[] => {
  const cards: Card[] = [];
  for (let suit = 0; suit < 4; suit++) {
    for (let value = 3; value <= 15; value++) cards.push(new Card(value, suit as Suit));
  }
  for (let index = cards.length - 1; index > 0; index--) {
    const swapIndex = Math.floor(Math.random() * (index + 1));
    [cards[index], cards[swapIndex]] = [cards[swapIndex], cards[index]];
  }
  return cards;
};

export const evaluateBlackjackHand = (cards: Card[]): BlackjackHandValue => {
  const aces = cards.filter(card => card.value === 14).length;
  let score = cards.reduce((total, card) => total + cardPoint(card), 0);
  let softAces = aces;
  while (score > 21 && softAces > 0) {
    score -= 10;
    softAces--;
  }

  if (cards.length === 2 && aces === 2) {
    return { score: 21, kind: 'XI_BAN', label: 'Xì Bàn', strength: 500 };
  }
  if (cards.length === 2 && aces === 1 && cards.some(card => cardPoint(card) === 10)) {
    return { score: 21, kind: 'XI_DACH', label: 'Xì Dách', strength: 400 };
  }
  if (cards.length === 5 && score <= 21) {
    return { score, kind: 'NGU_LINH', label: `Ngũ Linh ${score}`, strength: 300 + score };
  }
  if (score > 21) {
    return { score, kind: 'BUST', label: `Quắc ${score}`, strength: -1 };
  }
  return { score, kind: 'NORMAL', label: `${score} điểm`, strength: 100 + score };
};

export const compareBlackjackHands = (playerCards: Card[], dealerCards: Card[]): -1 | 0 | 1 => {
  const player = evaluateBlackjackHand(playerCards);
  const dealer = evaluateBlackjackHand(dealerCards);
  // A player who busts loses immediately, even if the dealer later busts too.
  if (player.kind === 'BUST') return -1;
  if (dealer.kind === 'BUST') return 1;
  if (player.strength === dealer.strength) return 0;
  return player.strength > dealer.strength ? 1 : -1;
};

export const shouldAutoStand = (cards: Card[]) => {
  const hand = evaluateBlackjackHand(cards);
  return hand.kind !== 'NORMAL' || cards.length >= 5;
};
