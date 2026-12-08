'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const registerVoice = require('../src/socketHandlers/voice');

const ROOT = path.join(__dirname, '..');
const VOICE_SOURCE = fs.readFileSync(path.join(ROOT, 'public/js/voice.js'), 'utf8');

function createStorage() {
  return {
    getItem() { return null; },
    setItem() {},
    removeItem() {}
  };
}

function loadVoiceManager(globals = {}) {
  const context = vm.createContext({
    module: { exports: {} },
    navigator: { userAgent: '', platform: '', maxTouchPoints: 0 },
    localStorage: createStorage(),
    console: { log() {}, warn() {}, error() {} },
    RTCSessionDescription: function RTCSessionDescription(description) { return description; },
    setTimeout: (fn, ms, ...args) => setTimeout(fn, ms, ...args).unref(),
    clearTimeout,
    Date,
    ...globals
  });
  vm.runInContext(`${VOICE_SOURCE}\nmodule.exports = VoiceManager;`, context, { filename: 'voice.js' });
  return context.module.exports;
}

test.after(() => {
  assert.deepEqual(process.getActiveResourcesInfo().filter((r) => r === 'Timeout'), [], 'no voice.js timer keeps the test process alive');
});

function createRelayHarness(overrides = {}) {
  const handlers = new Map();
  const outgoing = [];
  const socket = {
    id: 'sender-socket',
    user: { id: 1, username: 'sender', displayName: 'Sender', isAdmin: false },
    on(event, handler) { handlers.set(event, handler); },
    emit(event, payload) { outgoing.push({ target: socket.id, event, payload }); },
    join() {}
  };
  const voiceUsers = new Map([['11111111', new Map([
    [1, { id: 1, username: 'Sender', socketId: socket.id }],
    [2, { id: 2, username: 'Viewer', socketId: 'viewer-socket' }]
  ])]]);
  const io = {
    sockets: { sockets: new Map() },
    to(target) {
      return {
        emit(event, payload) { outgoing.push({ target, event, payload }); },
        to() { return this; }
      };
    }
  };
  const state = {
    channelUsers: new Map(),
    voiceUsers,
    voiceLastActivity: new Map(),
    activeMusic: new Map(),
    activeScreenSharers: new Map(),
    activeScreenSessions: new Map(),
    activeWebcamUsers: new Map(),
    activeWebcamStreamIds: new Map(),
    streamViewers: new Map(),
    pendingTempDelete: new Map(),
    pendingVoiceLeave: new Map()
  };
  registerVoice(socket, {
    io,
    // Every lookup finds a row, except the one for a timeout.
    db: { prepare: (sql) => ({ get: () => (/FROM mutes/.test(sql) ? undefined : { streams_enabled: 1 }) }) },
    state,
    userHasPermission: () => true,
    getUserEffectiveLevel: () => 0,
    getUserHighestRole: () => null,
    broadcastVoiceUsers() {},
    broadcastStreamInfo() {},
    emitOnlineUsers() {},
    handleVoiceLeave() {},
    touchVoiceActivity() {},
    pruneStaleVoiceUsers: () => [],
    getMentionableChannelMembers: () => [],
    getActiveMusicSyncState: () => null,
    getMusicQueuePayload: () => ({}),
    ...overrides
  });
  return { handlers, outgoing, state, socket, io };
}

test('webcam-started forwards the camera stream ID for remote track classification', () => {
  const { handlers, outgoing } = createRelayHarness();

  handlers.get('webcam-started')({ code: '11111111', streamId: 'camera-stream-1' });

  assert.equal(outgoing.length, 1);
  assert.equal(outgoing[0].event, 'webcam-started');
  assert.equal(outgoing[0].payload.streamId, 'camera-stream-1');
});

test('screen-share-started forwards the display stream ID for remote track classification', () => {
  const { handlers, outgoing } = createRelayHarness();

  handlers.get('screen-share-started')({ code: '11111111', streamId: 'screen-stream-1' });

  const start = outgoing.find(entry => entry.event === 'screen-share-started');
  assert.ok(start);
  assert.equal(start.payload.streamId, 'screen-stream-1');
});

test('late-join snapshots include active camera and screen stream IDs', () => {
  const { handlers, outgoing, state } = createRelayHarness();
  const code = '11111111';
  state.activeWebcamUsers.set(code, new Set([1]));
  state.activeWebcamStreamIds.set(code, new Map([[1, 'camera-stream-1']]));
  state.activeScreenSharers.set(code, new Set([1]));
  state.activeScreenSessions.set(code, new Map([[1, {
    transport: 'browser', sessionId: null, hasAudio: false, streamId: 'screen-stream-1'
  }]]));

  const originalSetTimeout = global.setTimeout;
  global.setTimeout = () => ({ unref() {} });
  try {
    handlers.get('voice-join')({ code });
  } finally {
    global.setTimeout = originalSetTimeout;
  }

  const webcamSnapshot = outgoing.find(entry => entry.event === 'active-webcam-users');
  const screenSnapshot = outgoing.find(entry => entry.event === 'active-screen-sharers');
  assert.equal(webcamSnapshot.payload.users[0].streamId, 'camera-stream-1');
  assert.equal(screenSnapshot.payload.sharers[0].streamId, 'screen-stream-1');
});

test('joining voice in another channel takes the user\'s other client out of its call', () => {
  const log = [];
  const { handlers, state, io } = createRelayHarness({
    handleVoiceLeave(leaving, code) { log.push(['leave', leaving.id, code]); }
  });
  io.sockets.sockets.set('phone-socket', { id: 'phone-socket', emit(event, payload) { log.push([event, payload]); } });
  state.voiceUsers.get('11111111').delete(1);
  state.voiceUsers.set('22222222', new Map([[1, { id: 1, username: 'Sender', socketId: 'phone-socket' }]]));

  handlers.get('voice-join')({ code: '11111111' });

  // Told before it leaves: the roster sent while it leaves would otherwise
  // have the phone rejoin.
  assert.deepEqual(log, [
    ['voice-kicked', { channelCode: '22222222', reason: 'Joined from another client' }],
    ['leave', 'phone-socket', '22222222']
  ]);
});

test('joining voice in the same channel tells the user\'s other client before the roster', () => {
  const received = [];
  const { handlers, state, io } = createRelayHarness({
    // As the real one does, drop the phone's entry and send the roster,
    // which reaches the phone through its channel:11111111 room.
    handleVoiceLeave(leaving, code) {
      state.voiceUsers.get(code).delete(leaving.user.id);
      leaving.emit('voice-users-update', { channelCode: code, users: [...state.voiceUsers.get(code).keys()] });
    }
  });
  io.sockets.sockets.set('phone-socket', { id: 'phone-socket', user: { id: 1 }, emit(event, payload) { received.push([event, payload]); } });
  state.voiceUsers.get('11111111').set(1, { id: 1, username: 'Sender', socketId: 'phone-socket' });

  handlers.get('voice-join')({ code: '11111111' });

  // Told before the roster without it, which would otherwise have the
  // phone rejoin.
  assert.deepEqual(received, [
    ['voice-kicked', { channelCode: '11111111', reason: 'Joined from another client' }],
    ['voice-users-update', { channelCode: '11111111', users: [2] }]
  ]);
});

test('a full room still lets the user move their call to another client', () => {
  const log = [];
  const { handlers, outgoing, state, io, socket } = createRelayHarness({
    db: { prepare: (sql) => ({ get: () => (/FROM mutes/.test(sql) ? undefined : { streams_enabled: 1, voice_user_limit: 2 }) }) },
    handleVoiceLeave(leaving, code) { log.push(['leave', leaving.id, code]); }
  });
  io.sockets.sockets.set('phone-socket', { id: 'phone-socket', emit(event, payload) { log.push([event, payload]); } });
  // The room is at its limit of 2: the user on their phone, and Viewer.
  state.voiceUsers.get('11111111').set(1, { id: 1, username: 'Sender', socketId: 'phone-socket' });

  handlers.get('voice-join')({ code: '11111111' });

  assert.deepEqual(outgoing.filter(entry => entry.event === 'error-msg'), []);
  assert.deepEqual(log, [
    ['voice-kicked', { channelCode: '11111111', reason: 'Joined from another client' }],
    ['leave', 'phone-socket', '11111111']
  ]);
  assert.equal(state.voiceUsers.get('11111111').get(1).socketId, socket.id);
});

test('voice relay accepts large gathered SDP and preserves offer correlation', () => {
  const { handlers, outgoing } = createRelayHarness();
  const largeSdp = `v=0\r\n${'a=candidate:screen-share-candidate\r\n'.repeat(1000)}`;

  handlers.get('voice-offer')({
    code: '11111111',
    targetUserId: 2,
    offerId: '1-screen-offer-1',
    offer: { type: 'offer', sdp: largeSdp }
  });

  assert.equal(outgoing.length, 1);
  assert.equal(outgoing[0].target, 'viewer-socket');
  assert.equal(outgoing[0].event, 'voice-offer');
  assert.equal(outgoing[0].payload.offerId, '1-screen-offer-1');
  assert.equal(outgoing[0].payload.offer.sdp, largeSdp);

  handlers.get('voice-answer')({
    code: '11111111',
    targetUserId: 2,
    offerId: '1-screen-offer-1',
    answer: { type: 'answer', sdp: largeSdp }
  });
  assert.equal(outgoing.length, 2);
  assert.equal(outgoing[1].payload.offerId, '1-screen-offer-1');

  handlers.get('voice-offer')({
    code: '11111111',
    targetUserId: 2,
    offerId: 'too-large',
    offer: { type: 'offer', sdp: 'x'.repeat(66000) }
  });
  assert.equal(outgoing.length, 2);
});

test('an unanswered offer is rolled back and queued for retry', async () => {
  const VoiceManager = loadVoiceManager();
  const voice = Object.create(VoiceManager.prototype);
  let rollback = null;
  let drainCalls = 0;
  const connection = {
    signalingState: 'have-local-offer',
    async setLocalDescription(description) {
      rollback = description;
      this.signalingState = 'stable';
    }
  };
  const peer = {
    connection,
    _awaitingAnswer: true,
    _activeOfferId: 'offer-current',
    _offerAnswerTimer: null,
    _offerTimeoutCount: 0,
    _offerIsIceRestart: false,
    _offerChannelCode: '11111111',
    _renegotiateQueued: false
  };
  voice.peers = new Map([[2, peer]]);
  voice._drainQueuedRenegotiation = userId => {
    assert.equal(userId, 2);
    drainCalls++;
  };

  assert.equal(await voice._recoverTimedOutOffer(2, connection, 'offer-stale'), false);
  assert.equal(rollback, null);

  assert.equal(await voice._recoverTimedOutOffer(2, connection, 'offer-current'), true);
  assert.deepEqual(JSON.parse(JSON.stringify(rollback)), { type: 'rollback' });
  assert.equal(peer._awaitingAnswer, false);
  assert.equal(peer._activeOfferId, null);
  assert.equal(peer._renegotiateQueued, true);
  assert.equal(peer._offerTimeoutCount, 1);
  assert.equal(drainCalls, 1);
});

test('a late answer cannot satisfy a newer correlated offer', async () => {
  const VoiceManager = loadVoiceManager();
  const handlers = {};
  const voice = Object.create(VoiceManager.prototype);
  voice.socket = { on: (event, handler) => { handlers[event] = handler; } };
  voice.peers = new Map();
  voice._setupSocketListeners();

  let applied = 0;
  const connection = {
    signalingState: 'have-local-offer',
    async setRemoteDescription() {
      applied++;
      this.signalingState = 'stable';
    }
  };
  const peer = {
    connection,
    _awaitingAnswer: true,
    _activeOfferId: 'offer-new',
    _offerAnswerTimer: null,
    _offerTimeoutCount: 2,
    _renegotiateQueued: false,
    _pendingCandidates: []
  };
  voice.peers.set(2, peer);

  await handlers['voice-answer']({
    from: { id: 2 },
    offerId: 'offer-old',
    answer: { type: 'answer', sdp: 'stale' }
  });
  assert.equal(applied, 0);
  assert.equal(peer._activeOfferId, 'offer-new');

  await handlers['voice-answer']({
    from: { id: 2 },
    answer: { type: 'answer', sdp: 'legacy-stale' }
  });
  assert.equal(applied, 0);
  assert.equal(peer._activeOfferId, 'offer-new');

  await handlers['voice-answer']({
    from: { id: 2 },
    offerId: 'offer-new',
    answer: { type: 'answer', sdp: 'current' }
  });
  assert.equal(applied, 1);
  assert.equal(peer._awaitingAnswer, false);
  assert.equal(peer._activeOfferId, null);
  assert.equal(peer._offerTimeoutCount, 0);
});

test('rollback failure preserves the pending offer and rearms recovery', async () => {
  const VoiceManager = loadVoiceManager();
  const voice = Object.create(VoiceManager.prototype);
  let scheduled = null;
  const connection = {
    signalingState: 'have-local-offer',
    async setLocalDescription() { throw new Error('rollback failed'); }
  };
  const peer = {
    connection,
    _awaitingAnswer: true,
    _activeOfferId: 'offer-current',
    _offerAnswerTimer: null,
    _offerTimeoutCount: 0,
    _renegotiateQueued: false
  };
  voice.peers = new Map([[2, peer]]);
  voice._scheduleOfferAnswerTimeout = (userId, conn, offerId) => {
    scheduled = { userId, conn, offerId };
  };

  assert.equal(await voice._recoverTimedOutOffer(2, connection, 'offer-current'), false);
  assert.equal(peer._awaitingAnswer, true);
  assert.equal(peer._activeOfferId, 'offer-current');
  assert.equal(peer._recoveringTimedOutOffer, false);
  assert.deepEqual(scheduled, { userId: 2, conn: connection, offerId: 'offer-current' });
});

test('automatic offer recovery stops after its bounded retry budget', async () => {
  const VoiceManager = loadVoiceManager();
  const voice = Object.create(VoiceManager.prototype);
  let drainCalls = 0;
  const connection = {
    signalingState: 'have-local-offer',
    async setLocalDescription() { this.signalingState = 'stable'; }
  };
  const peer = {
    connection,
    _awaitingAnswer: true,
    _activeOfferId: 'offer-four',
    _offerAnswerTimer: null,
    _offerTimeoutCount: 3,
    _renegotiateQueued: false
  };
  voice.peers = new Map([[2, peer]]);
  voice._drainQueuedRenegotiation = () => { drainCalls++; };

  assert.equal(await voice._recoverTimedOutOffer(2, connection, 'offer-four'), true);
  assert.equal(peer._offerTimeoutCount, 4);
  assert.equal(peer._renegotiateQueued, false);
  assert.equal(peer._offerRecoveryExhausted, true);
  assert.equal(drainCalls, 0);
});

test('a peer that advertised offer IDs cannot answer without correlation', async () => {
  const VoiceManager = loadVoiceManager();
  const handlers = {};
  const voice = Object.create(VoiceManager.prototype);
  voice.socket = { on: (event, handler) => { handlers[event] = handler; } };
  voice.peers = new Map();
  voice._setupSocketListeners();

  let applied = 0;
  const peer = {
    connection: {
      signalingState: 'have-local-offer',
      async setRemoteDescription() { applied++; }
    },
    _awaitingAnswer: true,
    _activeOfferId: 'offer-current',
    _offerTimeoutCount: 0,
    _supportsOfferIds: true
  };
  voice.peers.set(2, peer);

  await handlers['voice-answer']({
    from: { id: 2 },
    answer: { type: 'answer', sdp: 'uncorrelated' }
  });
  assert.equal(applied, 0);
  assert.equal(peer._awaitingAnswer, true);
});

test('a new media event restarts an exhausted offer recovery budget', async () => {
  const VoiceManager = loadVoiceManager();
  const voice = Object.create(VoiceManager.prototype);
  const emissions = [];
  const connection = {
    signalingState: 'stable',
    async createOffer() { return { type: 'offer', sdp: 'fresh' }; },
    async setLocalDescription() { this.signalingState = 'have-local-offer'; }
  };
  const peer = {
    connection,
    _makingOffer: false,
    _awaitingAnswer: false,
    _offerTimeoutCount: 4,
    _offerRecoveryExhausted: true,
    _renegotiateQueued: false,
    _queuedIceRestart: false
  };
  voice.peers = new Map([[2, peer]]);
  voice.currentChannel = '11111111';
  voice.localUserId = 1;
  voice.socket = { emit: (event, payload) => emissions.push({ event, payload }) };
  voice._scheduleOfferAnswerTimeout = () => {};

  assert.equal(await voice._renegotiate(2, connection), true);
  assert.equal(peer._offerRecoveryExhausted, false);
  assert.equal(peer._offerTimeoutCount, 0);
  assert.equal(emissions.length, 1);
  assert.equal(emissions[0].event, 'voice-offer');
  assert.equal(emissions[0].payload.offerId, peer._activeOfferId);
});

test('signaling state guards defer cleanup and drain during recovery', async () => {
  class FakeMediaStream {
    constructor(tracks = []) { this.tracks = tracks; }
    getTracks() { return this.tracks; }
  }
  class FakePeerConnection {
    constructor() {
      this.signalingState = 'stable';
      this.connectionState = 'new';
      this.iceConnectionState = 'new';
      this.listeners = {};
    }
    addEventListener(event, handler) { this.listeners[event] = handler; }
    getReceivers() { return []; }
    close() {}
  }
  const VoiceManager = loadVoiceManager({
    MediaStream: FakeMediaStream,
    RTCPeerConnection: FakePeerConnection
  });
  const voice = Object.create(VoiceManager.prototype);
  voice.peers = new Map();
  voice.rtcConfig = {};
  voice.localStream = null;
  voice.audioBitrate = 0;
  voice.screenStream = null;
  voice.isScreenSharing = false;
  voice.webcamStream = null;
  voice.isWebcamActive = false;
  voice.screenSharers = new Set();
  voice.webcamUsers = new Set();
  voice.deafenedUsers = new Set();
  voice._screenDelivered = new Set();
  let drainCalls = 0;
  voice._drainQueuedRenegotiation = () => { drainCalls++; };

  await voice._createPeer(2, 'Viewer', false);
  const peer = voice.peers.get(2);
  peer._awaitingAnswer = true;
  peer._activeOfferId = 'offer-current';
  peer._renegotiateQueued = true;
  peer._recoveringTimedOutOffer = true;
  peer.connection.listeners.signalingstatechange();
  assert.equal(peer._awaitingAnswer, true);
  assert.equal(peer._activeOfferId, 'offer-current');
  assert.equal(drainCalls, 0);

  peer._recoveringTimedOutOffer = false;
  peer._awaitingAnswer = false;
  peer._handlingRemoteOffer = true;
  peer.connection.listeners.signalingstatechange();
  assert.equal(drainCalls, 0);

  peer._handlingRemoteOffer = false;
  peer.connection.listeners.signalingstatechange();
  assert.equal(drainCalls, 1);
});

test('glare rollback failure preserves the outgoing offer and rearms its timer', async () => {
  const VoiceManager = loadVoiceManager();
  const handlers = {};
  const voice = Object.create(VoiceManager.prototype);
  voice.socket = { on: (event, handler) => { handlers[event] = handler; } };
  voice.localUserId = 1;
  voice.peers = new Map();
  voice._setupSocketListeners();

  let scheduled = null;
  const connection = {
    signalingState: 'have-local-offer',
    connectionState: 'connected',
    iceConnectionState: 'connected',
    async setLocalDescription() { throw new Error('rollback failed'); }
  };
  const peer = {
    connection,
    _makingOffer: false,
    _awaitingAnswer: true,
    _activeOfferId: 'offer-current',
    _offerAnswerTimer: null,
    _offerIsIceRestart: false,
    _renegotiateQueued: false
  };
  voice.peers.set(2, peer);
  voice._scheduleOfferAnswerTimeout = (userId, conn, offerId) => {
    scheduled = { userId, conn, offerId };
  };

  await handlers['voice-offer']({
    from: { id: 2, username: 'Viewer' },
    offerId: 'remote-offer',
    offer: { type: 'offer', sdp: 'remote' }
  });
  assert.equal(peer._awaitingAnswer, true);
  assert.equal(peer._activeOfferId, 'offer-current');
  assert.equal(peer._handlingRemoteOffer, false);
  assert.deepEqual(scheduled, { userId: 2, conn: connection, offerId: 'offer-current' });
});

// A browser runs description calls one after another, so an offer applied
// while our answer is still being applied waits for that answer. As in a
// browser, a remote description changes the state only once it is applied,
// each change fires signalingstatechange, and createOffer() rejects unless
// the state is stable or have-local-offer.
function createChainedConnection() {
  let chain = Promise.resolve();
  let releaseAnswer;
  const answerGate = new Promise(resolve => { releaseAnswer = resolve; });
  const run = (op) => {
    const result = chain.then(op);
    chain = result.catch(() => {});
    return result;
  };
  const listeners = new Set();
  const setState = (state) => {
    connection.signalingState = state;
    listeners.forEach(listener => listener());
  };
  const connection = {
    signalingState: 'have-local-offer',
    connectionState: 'connected',
    iceConnectionState: 'connected',
    remoteDescription: { type: 'offer' },
    addEventListener(event, listener) { if (event === 'signalingstatechange') listeners.add(listener); },
    removeEventListener(event, listener) { listeners.delete(listener); },
    setRemoteDescription(description) {
      return run(async () => {
        if (description.type === 'answer') await answerGate;
        else await new Promise(resolve => setTimeout(resolve, 0));
        connection.remoteDescription = description;
        setState(description.type === 'offer' ? 'have-remote-offer' : 'stable');
      });
    },
    setLocalDescription(description) {
      return run(() => {
        if (description.type === 'rollback' && connection.signalingState === 'stable') {
          throw new Error('InvalidStateError: nothing to roll back');
        }
        setState(description.type === 'offer' ? 'have-local-offer' : 'stable');
      });
    },
    createAnswer() { return run(() => ({ type: 'answer', sdp: 'local-answer' })); },
    createOffer() {
      return run(() => {
        if (connection.signalingState !== 'stable' && connection.signalingState !== 'have-local-offer') {
          throw new Error(`InvalidStateError: createOffer in ${connection.signalingState}`);
        }
        return { type: 'offer', sdp: 'local-offer' };
      });
    }
  };
  return { connection, releaseAnswer };
}

async function offerWhileApplyingAnswer(localUserId, { renegotiateQueued = false, localChange = null } = {}) {
  const VoiceManager = loadVoiceManager();
  const handlers = {};
  const emitted = [];
  const voice = Object.create(VoiceManager.prototype);
  voice.socket = {
    on: (event, handler) => { handlers[event] = handler; },
    emit: (event, payload) => emitted.push({ event, payload })
  };
  voice.localUserId = localUserId;
  voice.currentChannel = '11111111';
  voice.peers = new Map();
  voice._scheduleOfferAnswerTimeout = () => {};
  voice._setupSocketListeners();

  const { connection, releaseAnswer } = createChainedConnection();
  const peer = {
    connection,
    _makingOffer: false,
    _awaitingAnswer: true,
    _activeOfferId: 'our-offer',
    _offerAnswerTimer: null,
    _offerTimeoutCount: 0,
    _offerIsIceRestart: false,
    _renegotiateQueued: renegotiateQueued,
    _queuedIceRestart: false,
    _pendingCandidates: []
  };
  voice.peers.set(2, peer);

  const answerHandled = handlers['voice-answer']({
    from: { id: 2 },
    offerId: 'our-offer',
    answer: { type: 'answer', sdp: 'their-answer' }
  });
  const offerHandled = handlers['voice-offer']({
    from: { id: 2, username: 'Peer' },
    offerId: 'their-follow-up',
    offer: { type: 'offer', sdp: 'their-follow-up' }
  });
  // A camera, screen or ICE change made before the answer is applied.
  const localChangeHandled = localChange && voice._renegotiate(2, connection, localChange);
  releaseAnswer();
  await Promise.all([answerHandled, offerHandled, localChangeHandled]);
  await new Promise(resolve => setImmediate(resolve));
  return { emitted, connection, peer };
}

test('the impolite side answers an offer that arrives while it applies an answer', async () => {
  // Local id 3 against peer 2: we are impolite.
  const { emitted, connection } = await offerWhileApplyingAnswer(3);
  assert.deepEqual(emitted.map(entry => entry.event), ['voice-answer']);
  assert.equal(emitted[0].payload.offerId, 'their-follow-up');
  assert.equal(connection.signalingState, 'stable');
});

test('the polite side does not re-offer an offer that was answered during glare', async () => {
  // Local id 1 against peer 2: we are polite.
  const { emitted, connection, peer } = await offerWhileApplyingAnswer(1);
  assert.deepEqual(emitted.map(entry => entry.event), ['voice-answer']);
  assert.equal(emitted[0].payload.offerId, 'their-follow-up');
  assert.equal(connection.signalingState, 'stable');
  assert.equal(peer._renegotiateQueued, false);
});

test('a local change made while an answer and an offer are applied is offered after them', async () => {
  // Local id 3 is impolite against peer 2, local id 1 is polite.
  for (const localUserId of [3, 1]) {
    const { emitted, connection, peer } = await offerWhileApplyingAnswer(localUserId, { localChange: { iceRestart: true } });
    assert.deepEqual(emitted.map(entry => entry.event), ['voice-answer', 'voice-offer'], `local id ${localUserId}`);
    assert.equal(emitted[0].payload.offerId, 'their-follow-up');
    assert.equal(connection.signalingState, 'have-local-offer');
    assert.equal(peer._offerIsIceRestart, true);
    assert.equal(peer._renegotiateQueued, false);
  }
});

test('a queued change is offered after answering an offer that arrived while applying an answer', async () => {
  // Local id 3 is impolite against peer 2, local id 1 is polite.
  for (const localUserId of [3, 1]) {
    const { emitted, connection, peer } = await offerWhileApplyingAnswer(localUserId, { renegotiateQueued: true });
    assert.deepEqual(emitted.map(entry => entry.event), ['voice-answer', 'voice-offer'], `local id ${localUserId}`);
    assert.equal(emitted[0].payload.offerId, 'their-follow-up');
    assert.equal(connection.signalingState, 'have-local-offer');
    assert.equal(peer._awaitingAnswer, true);
    assert.equal(peer._renegotiateQueued, false);
  }
});

// Two clients (user ids 1 and 2) whose offers and answers wait in an outbox
// until the test delivers them, as the server relays them. Like a browser,
// each fake connection puts one session id on the o= line of every
// description it makes.
function createVoicePair() {
  let sessions = 0;
  class FakeMediaStream {
    getTracks() { return []; }
  }
  class FakePeerConnection {
    constructor() {
      this.session = ++sessions;
      this.version = 0;
      this.signalingState = 'stable';
      this.connectionState = 'new';
      this.iceConnectionState = 'new';
      this.localDescription = null;
      this.remoteDescription = null;
      this.settledLocalDescription = null;
      this.listeners = [];
    }
    addEventListener(event, handler) { if (event === 'signalingstatechange') this.listeners.push(handler); }
    removeEventListener(event, handler) { this.listeners = this.listeners.filter(h => h !== handler); }
    getReceivers() { return []; }
    getSenders() { return []; }
    setSignalingState(state) {
      this.signalingState = state;
      for (const handler of this.listeners) handler();
    }
    assertOpen() {
      if (this.signalingState === 'closed') throw new Error('InvalidStateError: closed');
    }
    describe(type) {
      return { type, sdp: `v=0\r\no=- ${this.session} ${this.version++} IN IP4 127.0.0.1\r\n` };
    }
    async createOffer() { this.assertOpen(); return this.describe('offer'); }
    async createAnswer() { this.assertOpen(); return this.describe('answer'); }
    async setLocalDescription(description) {
      this.assertOpen();
      if (description.type === 'rollback') {
        if (this.signalingState !== 'have-local-offer') throw new Error('InvalidStateError: nothing to roll back');
        this.localDescription = this.settledLocalDescription;
        return this.setSignalingState('stable');
      }
      this.localDescription = description;
      if (description.type === 'answer') this.settledLocalDescription = description;
      this.setSignalingState(description.type === 'offer' ? 'have-local-offer' : 'stable');
    }
    async setRemoteDescription(description) {
      this.assertOpen();
      const expected = description.type === 'offer' ? 'stable' : 'have-local-offer';
      if (this.signalingState !== expected) {
        throw new Error(`InvalidStateError: remote ${description.type} in ${this.signalingState}`);
      }
      this.remoteDescription = description;
      if (description.type === 'answer') this.settledLocalDescription = this.localDescription;
      this.setSignalingState(description.type === 'offer' ? 'have-remote-offer' : 'stable');
    }
    close() {
      this.signalingState = this.connectionState = this.iceConnectionState = 'closed';
    }
  }
  const VoiceManager = loadVoiceManager({
    MediaStream: FakeMediaStream,
    RTCPeerConnection: FakePeerConnection,
    document: { getElementById: () => null },
    // The ICE restart arms a 5 s recovery check; it must not hold the test open.
    setTimeout: (fn, ms) => setTimeout(fn, ms).unref()
  });
  const outbox = [];
  const clients = {};
  for (const id of [1, 2]) {
    const handlers = {};
    const voice = Object.create(VoiceManager.prototype);
    voice.socket = {
      on: (event, handler) => { handlers[event] = handler; },
      emit: (event, payload) => {
        if (event === 'voice-offer' || event === 'voice-answer') outbox.push({ from: id, event, payload });
      }
    };
    voice.localUserId = id;
    voice.currentChannel = '11111111';
    voice.peers = new Map();
    voice.rtcConfig = {};
    voice.localStream = null;
    voice.audioBitrate = 0;
    voice.screenStream = null;
    voice.isScreenSharing = false;
    voice.webcamStream = null;
    voice.isWebcamActive = false;
    voice.screenSharers = new Set();
    voice.webcamUsers = new Set();
    voice.deafenedUsers = new Set();
    voice._screenDelivered = new Set();
    voice.screenGainNodes = new Map();
    voice.gainNodes = new Map();
    voice._armLinkWatch = () => {};
    voice._scheduleOfferAnswerTimeout = () => {};
    voice._stopAnalyser = () => {};
    voice._setupSocketListeners();
    clients[id] = { voice, handlers };
  }
  // Delivers everything sent so far in one go, so offers already on the wire
  // cross, then repeats until no signalling is left.
  async function deliver() {
    for (let round = 0; outbox.length && round < 10; round++) {
      await Promise.all(outbox.splice(0).map(({ from, event, payload }) => {
        const message = { from: { id: from, username: `User ${from}` }, offerId: payload.offerId, channelCode: payload.code };
        if (event === 'voice-offer') message.offer = payload.offer;
        else message.answer = payload.answer;
        return clients[payload.targetUserId].handlers[event](message);
      }));
      await new Promise(resolve => setImmediate(resolve));
    }
  }
  async function connect() {
    await clients[1].voice._createPeer(2, 'User 2', true);
    await deliver();
    return [clients[1].voice.peers.get(2).connection, clients[2].voice.peers.get(1).connection];
  }
  return { clients, deliver, connect };
}

function assertNegotiated(first, second) {
  assert.equal(first.signalingState, 'stable');
  assert.equal(second.signalingState, 'stable');
  assert.equal(first.remoteDescription.sdp, second.localDescription.sdp);
  assert.equal(second.remoteDescription.sdp, first.localDescription.sdp);
}

test('ICE restarts that cross between two failed connections repair both connections', async () => {
  const { clients, deliver, connect } = createVoicePair();
  const [first, second] = await connect();
  assertNegotiated(first, second);

  // Both ends see the path fail and restart ICE before either restart arrives.
  for (const connection of [first, second]) {
    connection.connectionState = connection.iceConnectionState = 'failed';
    connection.onconnectionstatechange();
  }
  await new Promise(resolve => setImmediate(resolve));
  await deliver();

  assert.equal(clients[1].voice.peers.get(2).connection, first);
  assert.equal(clients[2].voice.peers.get(1).connection, second);
  assertNegotiated(first, second);
});

test('an offer from a reconnected remote still replaces a failed connection', async () => {
  const { clients, deliver, connect } = createVoicePair();
  const [first] = await connect();
  first.connectionState = first.iceConnectionState = 'failed';

  // User 2 reconnected: a new connection, so a new SDP session.
  clients[2].voice._removePeer(1);
  await clients[2].voice._createPeer(1, 'User 1', true);
  await deliver();

  const replacement = clients[1].voice.peers.get(2).connection;
  assert.notEqual(replacement, first);
  assert.equal(first.signalingState, 'closed');
  assertNegotiated(replacement, clients[2].voice.peers.get(1).connection);
});

test('removing a peer cancels its pending offer timer', () => {
  const cleared = [];
  const VoiceManager = loadVoiceManager({
    clearTimeout: handle => { cleared.push(handle); },
    document: { getElementById: () => null }
  });
  const voice = Object.create(VoiceManager.prototype);
  let closed = false;
  voice.peers = new Map([[2, {
    connection: { close() { closed = true; } },
    _offerAnswerTimer: 42
  }]]);
  voice.screenGainNodes = new Map();
  voice.gainNodes = new Map();
  voice._screenDelivered = new Set();
  voice._stopAnalyser = () => {};

  voice._removePeer(2);
  assert.deepEqual(cleared, [42]);
  assert.equal(closed, true);
  assert.equal(voice.peers.has(2), false);
});

test('a peer created while waiting for the screen start ack does not end the share', async () => {
  // Browsers refuse a second sender for the same track.
  class FakePeerConnection {
    constructor() { this.senders = []; }
    getSenders() { return this.senders.slice(); }
    addTrack(track) {
      if (this.senders.some(s => s.track === track)) {
        const err = new Error('A sender already exists for the track.');
        err.name = 'InvalidAccessError';
        throw err;
      }
      const sender = { track, getParameters: () => ({ encodings: [{}] }), setParameters: () => Promise.resolve() };
      this.senders.push(sender);
      return sender;
    }
    addEventListener() {}
  }
  const videoTrack = { kind: 'video', readyState: 'live', stop() { this.readyState = 'ended'; } };
  const audioTrack = { kind: 'audio', readyState: 'live', stop() { this.readyState = 'ended'; } };
  const screenStream = {
    id: 'screen-stream-1',
    getTracks: () => [videoTrack, audioTrack],
    getVideoTracks: () => [videoTrack],
    getAudioTracks: () => [audioTrack]
  };
  const VoiceManager = loadVoiceManager({
    window: {},
    navigator: {
      userAgent: '', platform: '', maxTouchPoints: 0,
      mediaDevices: { getDisplayMedia: async () => screenStream }
    },
    RTCPeerConnection: FakePeerConnection,
    MediaStream: class MediaStream { addTrack() {} }
  });
  const voice = Object.create(VoiceManager.prototype);
  const emitted = [];
  voice.socket = {
    connected: true,
    emit(event, payload, ack) {
      emitted.push(event);
      if (event !== 'screen-share-started') return;
      // A joiner's voice-offer lands before the server's ack.
      voice._createPeer(3, 'joiner', false).then(() => ack({ ok: true }));
    }
  };
  voice.inVoice = true;
  voice.currentChannel = '11111111';
  voice.isScreenSharing = false;
  voice.screenResolution = 1080;
  voice.screenFrameRate = 30;
  voice.screenSharers = new Set();
  voice.deafenedUsers = new Set();
  voice.peers = new Map([[2, { connection: new FakePeerConnection(), username: 'viewer' }]]);
  voice._armLinkWatch = () => {};
  const renegotiated = [];
  voice._renegotiate = async userId => { renegotiated.push(userId); };

  assert.equal(await voice.shareScreen(), true);
  assert.equal(voice.isScreenSharing, true);
  assert.equal(videoTrack.readyState, 'live');
  assert.ok(!emitted.includes('screen-share-stopped'));
  for (const userId of [2, 3]) {
    const tracks = voice.peers.get(userId).connection.getSenders().map(s => s.track);
    assert.deepEqual(tracks, [videoTrack, audioTrack]);
  }
  assert.deepEqual(renegotiated.sort(), [2, 3]);
});
