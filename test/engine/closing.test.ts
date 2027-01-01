import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixedMessage } from '../../src/platform/engine/closing';
import type { Outcome, Understanding } from '../../src/shared/types';

const OUTCOMES: Outcome[] = ['RECOVERED', 'PARTIAL', 'LOST', 'REJECTED', 'DUPLICATE', 'RELEASED', 'RELEASE_REFUSED'];
const LANGUAGES: Array<Understanding['language']> = ['en', 'bn', 'banglish'];
const BANGLA_SCRIPT = /[\u0980-\u09ff]/;

const NEGATED = /\bnever\b|\bdo not\b|\bdon't\b|না।|না\.|দেবেন না|করবেন না|\bdeben na\b|\bkorben na\b/i;
const REQUEST: Record<Understanding['language'], RegExp> = {
  en: /\b(?:send|give|tell|share|provide|enter|type|write|reply|confirm|ask)\b[^.!?]*\b(?:pin|otp|code)\b/i,
  bn: /(?:PIN|OTP|পিন|ওটিপি|কোড)[^।]*?(?:দিন|দেবেন|বলুন|পাঠান|জানান|শেয়ার|লিখুন|বসান)|(?:দিন|দেবেন|বলুন|পাঠান|জানান|শেয়ার|লিখুন|বসান)[^।]*?(?:PIN|OTP|পিন|ওটিপি|কোড)/,
  banglish: /\b(?:pin|otp|code)\b[^.!?]*\b(?:din|deben|bolun|pathan|janan|share|likhun|send|give|tell)\b|\b(?:send|give|tell|share|din|deben|bolun|pathan|janan|likhun)\b[^.!?]*\b(?:pin|otp|code)\b/i,
};

function asksForSecret(text: string, language: Understanding['language']): boolean {
  const sentences = text.split(/(?<=[.!?।])\s*/);
  return sentences.some((sentence) => !NEGATED.test(sentence) && REQUEST[language].test(sentence));
}

test('fixedMessage texts are not empty, hold no link and never ask for a PIN or code', () => {
  for (const language of LANGUAGES) {
    for (const outcome of OUTCOMES) {
      for (const owns of [true, false]) {
        const text = fixedMessage(language, outcome, owns);
        const label = `${language} ${outcome} owns=${owns}`;
        assert.equal(text.trim().length > 0, true, label);
        assert.equal(/https?:|www\./i.test(text), false, label);
        assert.equal(asksForSecret(text, language), false, label);
      }
    }
  }
});

test('fixedMessage gives each outcome its own owner text and one neutral text to others', () => {
  for (const language of LANGUAGES) {
    const owner = OUTCOMES.map((outcome) => fixedMessage(language, outcome, true));
    assert.equal(new Set(owner).size, OUTCOMES.length, language);
    const neutral = OUTCOMES.map((outcome) => fixedMessage(language, outcome, false));
    assert.equal(new Set(neutral).size, 1, language);
    assert.equal(owner.includes(neutral[0]), false, language);
  }
});

test('fixedMessage uses Bangla script only in bn texts', () => {
  for (const language of LANGUAGES) {
    for (const outcome of OUTCOMES) {
      for (const owns of [true, false]) {
        const text = fixedMessage(language, outcome, owns);
        assert.equal(BANGLA_SCRIPT.test(text), language === 'bn', `${language} ${outcome} owns=${owns}`);
      }
    }
  }
});

test('the check for PIN requests finds a request in every language', () => {
  assert.equal(asksForSecret('Please send us your PIN.', 'en'), true);
  assert.equal(asksForSecret('আপনার PIN দিন।', 'bn'), true);
  assert.equal(asksForSecret('Apnar PIN ta din.', 'banglish'), true);
});
