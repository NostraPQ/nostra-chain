// Protected links between nodes. After the two hellos, the nodes agree on keys with two methods at once, X25519 and
// ML-KEM-768 (post-quantum), so the link stays private unless both are broken. From then on every message is
// encrypted and can't be changed on the way (ChaCha20-Poly1305), and each node proves with an ML-DSA-65 signature
// that it holds its node key. The whole exchange is described in docs/protocol.md.
//
// This is not a rule of blocks. Blocks and payments are checked by work and signatures whatever the link is.
import { createCipheriv, createDecipheriv, createHash, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { ml_dsa65 } from '../vendor/post-quantum/ml-dsa.js';
import { ml_kem768 } from './vendor/ml-kem.js';
import { Refused } from './refused.js';

export const OFFER_SIZE = 32 + 1184; // X25519 public key | ML-KEM-768 public key
export const ANSWER_SIZE = 32 + 1088; // X25519 public key | ML-KEM-768 ciphertext
export const IDENTITY_SIZE = 1952 + 3309; // ML-DSA-65 public key | signature
export const TAG_SIZE = 16;
export const MODES = ['off', 'prefer', 'require'];

const cheat = reason => new Refused(reason, { cheat: true });
const sha256 = (...parts) => parts.reduce((hash, part) => hash.update(part), createHash('sha256')).digest();
const X25519_PUBLIC = Buffer.from('302a300506032b656e032100', 'hex'); // what comes before the 32 bytes in the standard form

function x25519() {
  const { publicKey, privateKey } = generateKeyPairSync('x25519');
  return { privateKey, publicKey: publicKey.export({ format: 'der', type: 'spki' }).subarray(-32) };
}
function x25519Shared(privateKey, theirs) {
  let shared;
  try {
    shared = diffieHellman({ privateKey, publicKey: createPublicKey({ key: Buffer.concat([X25519_PUBLIC, theirs]), format: 'der', type: 'spki' }) });
  } catch {
    throw cheat('It sent a key that can not be used.');
  }
  if (!shared.some(byte => byte)) throw cheat('It sent a key that can not be used.');
  return shared;
}

// --- The node key ----------------------------------------------------------------------------------

// A node key is an ML-DSA-65 key pair, made from 32 random bytes. `id` names the node: the SHA-256 of its public key.
export function nodeKey(seed = randomBytes(32)) {
  const { publicKey, secretKey } = ml_dsa65.keygen(Uint8Array.from(seed));
  return { seed: Buffer.from(seed), publicKey: Buffer.from(publicKey), secretKey, id: nodeId(publicKey) };
}
export const nodeId = publicKey => sha256('Nostra node v1\n', publicKey).toString('hex');

// Reads the node key from `file`, or makes one there. Only the 32 bytes are kept, readable by the owner alone.
// The file is a secret of this computer: it never goes into a copy that leaves it.
export function loadNodeKey(file) {
  if (!existsSync(file)) {
    const key = nodeKey();
    writeFileSync(file, `${JSON.stringify({ type: 'nostra-node-key', version: 1, seed: key.seed.toString('hex') })}\n`, { mode: 0o600, flag: 'wx' });
    chmodSync(file, 0o600);
    return key;
  }
  let seed;
  try {
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    if (saved.type !== 'nostra-node-key' || saved.version !== 1 || !/^[0-9a-f]{64}$/.test(saved.seed)) throw new TypeError('not a node key');
    seed = Buffer.from(saved.seed, 'hex');
  } catch (cause) {
    throw new Error(`The node key in ${file} can't be read. Move the file away and the node makes a new one. Other nodes will then see it as a new node.`, { cause });
  }
  return nodeKey(seed);
}

// --- The key exchange -------------------------------------------------------------------------------

// Everything both sides saw before the keys: the two hellos as sent, then the offer and the answer. The keys depend
// on all of it, so if anything was changed on the way the two sides get different keys and the link fails.
const transcriptOf = ({ helloDialler, helloListener, offer, answer }) => sha256('Nostra link v1\n', helloDialler, helloListener, offer, answer);

// Both secrets go in together. The keys come out safe as long as one of the two methods holds.
export function keysFrom(curveSecret, kemSecret, transcript) {
  const bytes = Buffer.from(hkdfSync('sha256', Buffer.concat([curveSecret, kemSecret]), transcript, 'Nostra link v1 keys', 64));
  return { fromDialler: bytes.subarray(0, 32), fromListener: bytes.subarray(32, 64) };
}

// The node that dialled starts. `offer` goes to the other node. `finish(answer, hellos)` gives the link.
export function startExchange() {
  const curve = x25519();
  const kem = ml_kem768.keygen();
  return {
    offer: Buffer.concat([curve.publicKey, kem.publicKey]),
    finish(answer, { helloDialler, helloListener }) {
      if (answer.length !== ANSWER_SIZE) throw cheat('A message had the wrong size.');
      const curveSecret = x25519Shared(curve.privateKey, answer.subarray(0, 32));
      const kemSecret = ml_kem768.decapsulate(Uint8Array.from(answer.subarray(32)), kem.secretKey);
      const transcript = transcriptOf({ helloDialler, helloListener, offer: this.offer, answer });
      return newLink(keysFrom(curveSecret, kemSecret, transcript), transcript, true);
    },
  };
}

// The node that was dialled answers. Returns the `answer` to send and the link.
export function answerExchange(offer, { helloDialler, helloListener }) {
  if (offer.length !== OFFER_SIZE) throw cheat('A message had the wrong size.');
  const curve = x25519();
  const curveSecret = x25519Shared(curve.privateKey, offer.subarray(0, 32));
  let sealed;
  try {
    sealed = ml_kem768.encapsulate(Uint8Array.from(offer.subarray(32)));
  } catch {
    throw cheat('It sent a key that can not be used.');
  }
  const answer = Buffer.concat([curve.publicKey, sealed.cipherText]);
  const transcript = transcriptOf({ helloDialler, helloListener, offer, answer });
  return { answer, link: newLink(keysFrom(curveSecret, sealed.sharedSecret, transcript), transcript, false) };
}

// --- The protected link -----------------------------------------------------------------------------

// Each direction has its own key and counts its messages. The count is the nonce, so a message that is repeated,
// left out or moved fails to open, and the link ends.
function newLink({ fromDialler, fromListener }, transcript, dialler) {
  const sendKey = dialler ? fromDialler : fromListener;
  const openKey = dialler ? fromListener : fromDialler;
  let sent = 0n;
  let opened = 0n;
  const nonce = count => {
    const bytes = Buffer.alloc(12);
    bytes.writeBigUInt64BE(count, 4);
    return bytes;
  };
  return {
    transcript,
    dialler,
    // One message, with its type inside: type 1 | body, encrypted, then the 16-byte tag.
    seal(type, body = new Uint8Array(0)) {
      const cipher = createCipheriv('chacha20-poly1305', sendKey, nonce(sent++), { authTagLength: TAG_SIZE });
      return Buffer.concat([cipher.update(Buffer.from([type])), cipher.update(body), cipher.final(), cipher.getAuthTag()]);
    },
    open(sealed) {
      if (sealed.length < 1 + TAG_SIZE) throw cheat('A protected message was too short.');
      const decipher = createDecipheriv('chacha20-poly1305', openKey, nonce(opened++), { authTagLength: TAG_SIZE });
      decipher.setAuthTag(sealed.subarray(sealed.length - TAG_SIZE));
      let plain;
      try {
        plain = Buffer.concat([decipher.update(sealed.subarray(0, sealed.length - TAG_SIZE)), decipher.final()]);
      } catch {
        throw cheat('A protected message was changed on the way, or came out of order.');
      }
      return { type: plain[0], body: plain.subarray(1) };
    },
  };
}

// --- Who is on the other side -----------------------------------------------------------------------

// A node signs this link's transcript and its own side of it, so the proof can't be used on another link or be sent
// back to the node that made it.
const proofText = (transcript, dialler) => Buffer.concat([Buffer.from('Nostra link v1 identity\n'), Buffer.from([dialler ? 1 : 2]), transcript]);

export const proveIdentity = (key, link) => Buffer.concat([key.publicKey, ml_dsa65.sign(proofText(link.transcript, link.dialler), key.secretKey)]);

// Checks the other node's proof. Returns its node id.
export function checkIdentity(body, link) {
  if (body.length !== IDENTITY_SIZE) throw cheat('A message had the wrong size.');
  const publicKey = body.subarray(0, 1952);
  let good = false;
  try {
    good = ml_dsa65.verify(Uint8Array.from(body.subarray(1952)), proofText(link.transcript, !link.dialler), Uint8Array.from(publicKey));
  } catch {}
  if (!good) throw cheat("It couldn't prove its node key.");
  return nodeId(publicKey);
}
