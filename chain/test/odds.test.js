import test from 'node:test';
import assert from 'node:assert/strict';
import { COIN, MAINNET_REWARD, rewardAt } from '../rules.js';
import { oddsOf, oddsWords, tryWorth, worthWords } from '../odds.js';

const reward = rewardAt({ reward: MAINNET_REWARD }, 1648); // 89.18378994 N
const words = (speed, difficulty) => oddsWords(oddsOf({ speed, difficulty, reward }));

// The check numbers of live/plans/pool-c-odds-check.md: every Nostra miner must say the same.
test('the odds line gives the check numbers, at the plan difficulty and at the live one of 15 Dec', () => {
  assert.equal(reward, 8_918_378_994n);
  const plan = 84_838_252;
  assert.deepEqual(words(160, plan), { wait: '6.1 days', chance: '15%', coins: '14.5' });
  assert.deepEqual(words(320, plan), { wait: '3.1 days', chance: '28%', coins: '29.1' });
  assert.deepEqual(words(550, plan), { wait: '1.8 days', chance: '43%', coins: '50' });
  assert.deepEqual(words(28_000, plan), { wait: '50 minutes', chance: 'over 99%', coins: '2,540' });
  const live = 312_038_975; // explorer.nostra.sh/api/status at height 1,647
  assert.deepEqual(words(160, live), { wait: '22.6 days', chance: '4%', coins: '3.95' });
  assert.deepEqual(words(320, live), { wait: '11.3 days', chance: '8%', coins: '7.9' });
  assert.deepEqual(words(550, live), { wait: '6.6 days', chance: '14%', coins: '13.6' });
  assert.deepEqual(words(28_000, live), { wait: '3.1 hours', chance: 'over 99%', coins: '691' });
});

test('the odds: the numbers behind the words, and nothing without a speed or a difficulty', () => {
  const odds = oddsOf({ speed: 320, difficulty: 84_838_252, reward });
  assert.ok(Math.abs(odds.perDay - 0.32589) < 1e-5);
  assert.ok(Math.abs(odds.wait - 265_119.5375) < 1e-3); // seconds
  assert.ok(Math.abs(odds.chance - (1 - Math.exp(-odds.perDay))) < 1e-12);
  assert.ok(Math.abs(odds.share - 320 / (84_838_252 / 60)) < 1e-12);
  for (const bad of [{ speed: 0, difficulty: 1 }, { speed: 5, difficulty: 0 }, { speed: NaN, difficulty: 1 }]) assert.equal(oddsOf({ ...bad, reward }), null);
  assert.equal(oddsWords(null), null);
  assert.deepEqual(words(1, 2_000_000_000), { wait: '23,148.1 days', chance: 'under 1%', coins: '0.00385' });
  assert.deepEqual(words(1_000_000, 1_000_000), { wait: '1 minute', chance: 'over 99%', coins: '7,710,000' });
  assert.equal(words(86_400, 86_400 * 86_400).wait, '1.0 day');
});

test("a try's worth: the share of a block it reached, and a block at 100% or more", () => {
  const target = 1000n;
  assert.equal(tryWorth(target, 1000n), 100);
  assert.equal(tryWorth(target, 500n), 200);
  assert.equal(tryWorth(target, 6849n), 14.6); // 14.60%, to 3 significant figures
  assert.equal(tryWorth(target, 1_000_000n), 0.1); // a near-miss: 1,000 times the target
  assert.equal(tryWorth(2n ** 255n, 2n ** 256n - 1n), 50);
  assert.equal(COIN, 100_000_000n);
  // In words: 3 significant figures, never an exponent (a closest try in the first seconds of a day is tiny).
  assert.equal(worthWords(14.6), '14.6%');
  assert.equal(worthWords(0.00103), '0.00103%');
  assert.equal(worthWords(1.03e-7), '0.000000103%');
  assert.equal(worthWords(100), 'a block');
  assert.equal(worthWords(130), 'a block');
});
