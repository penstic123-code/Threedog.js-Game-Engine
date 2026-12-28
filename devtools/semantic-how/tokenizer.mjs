// Offline WordPiece tokenizer reading HuggingFace tokenizer.json (BGE-small-zh-v1.5 compatible).
// Zero network access; produces BigInt64Array tensors { input_ids, attention_mask, token_type_ids }.
import { readFileSync } from 'node:fs';

const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3000-\u303f\uff00-\uffef]/;
const PUNCT_RE = /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/;

function pretokenize(text, lowercase = true) {
  let s = String(text ?? '').normalize('NFC');
  if (lowercase) s = s.toLowerCase();
  const tokens = [];
  let buf = '';
  const flush = () => { if (buf) { tokens.push(buf); buf = ''; } };
  for (const ch of s) {
    if (/\s/.test(ch)) {
      flush();
    } else if (CJK_RE.test(ch) || PUNCT_RE.test(ch)) {
      flush();
      tokens.push(ch);
    } else {
      buf += ch;
    }
  }
  flush();
  return tokens;
}

export function loadTokenizer(tokenizerJsonPath) {
  const raw = JSON.parse(readFileSync(tokenizerJsonPath, 'utf8'));
  const vocabObj = raw?.model?.vocab;
  if (!vocabObj || typeof vocabObj !== 'object') {
    throw new Error(`Invalid tokenizer.json at ${tokenizerJsonPath}: missing model.vocab`);
  }
  const vocab = new Map(Object.entries(vocabObj));
  const prefix = raw?.model?.continuing_subword_prefix ?? '##';
  const unkToken = raw?.model?.unk_token ?? '[UNK]';
  const clsToken = '[CLS]';
  const sepToken = '[SEP]';
  const padToken = '[PAD]';

  const unkId = vocab.get(unkToken) ?? 100;
  const clsId = vocab.get(clsToken) ?? 101;
  const sepId = vocab.get(sepToken) ?? 102;
  const padId = vocab.get(padToken) ?? 0;
  const lowercase = raw?.normalizer?.lowercase ?? true;

  const maxWord = raw.model.max_input_chars_per_word ?? 100;
  let longest = 0;
  for (const token of vocab.keys()) longest = Math.max(longest, token.length);
  function wordPiece(word) {
    if (word.length > 2 * maxWord) return [unkId];
    const chars = Array.from(word);
    if (chars.length > maxWord) return [unkId];
    if (vocab.has(word)) return [vocab.get(word)];
    const out = [];
    let start = 0;
    while (start < chars.length) {
      let end = Math.min(chars.length, start + longest);
      let hit = null;
      while (start < end) {
        const piece = (start > 0 ? prefix : '') + chars.slice(start, end).join('');
        if (vocab.has(piece)) {
          hit = vocab.get(piece);
          break;
        }
        end--;
      }
      if (hit === null) return [unkId];
      out.push(hit);
      start = end;
    }
    return out;
  }

  function encode(text, maxLength = 512) {
    const pieces = [clsId];
    for (const word of pretokenize(text, lowercase)) {
      for (const id of wordPiece(word)) {
        if (pieces.length >= maxLength - 1) break;
        pieces.push(id);
      }
      if (pieces.length >= maxLength - 1) break;
    }
    pieces.push(sepId);
    const len = pieces.length;
    const input_ids = new BigInt64Array(len);
    const attention_mask = new BigInt64Array(len);
    const token_type_ids = new BigInt64Array(len);
    for (let i = 0; i < len; i++) {
      input_ids[i] = BigInt(pieces[i]);
      attention_mask[i] = 1n;
      token_type_ids[i] = 0n;
    }
    return { input_ids, attention_mask, token_type_ids, length: len, padId };
  }

  return { encode, vocabSize: vocab.size, clsId, sepId, unkId, padId };
}
