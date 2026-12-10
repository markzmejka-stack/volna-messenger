import { $, esc, avatar, fmtDuration, toast, haptic, icon } from './ui.js';

const RTC_CONFIG = {
  iceServers: [
    { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
    { urls: 'stun:global.stun.twilio.com:3478' },
  ],
  iceCandidatePoolSize: 4,
};

const STATUS_TEXT = {
  ended: 'Звонок завершён',
  declined: 'Звонок отклонён',
  missed: 'Пропущенный звонок',
  disconnected: 'Связь прервалась',
  unavailable: 'Абонент не в сети',
  busy: 'Абонент уже разговаривает',
};

export class CallManager {
  constructor({ send, onChatRefresh }) {
    this.send = send;
    this.onChatRefresh = onChatRefresh;
    this.overlay = $('#callOverlay');
    this.audio = $('#remoteAudio');
    this.reset();

    $('#hangupBtn').onclick = () => this.hangup('ended');
    $('#declineBtn').onclick = () => this.decline();
    $('#acceptBtn').onclick = () => this.accept();
    $('#muteBtn').onclick = () => this.toggleMute();
    $('#speakerBtn').onclick = () => this.toggleSpeaker();
  }

  reset() {
    this.pc = null;
    this.localStream = null;
    this.remoteStream = null;
    this.chat = null;
    this.peerUser = null;
    this.callId = null;
    this.direction = null;
    this.state = 'idle';
    this.timer = null;
    this.startedAt = null;
    this.pendingCandidates = [];
    this.signalQueue = [];
    this.muted = false;
    this.speaker = false;
    if (this.audio) this.audio.srcObject = null;
  }

  isBusy() { return this.state !== 'idle'; }

  /* ------------------------------- overlay ui ------------------------------ */
  showOverlay({ tag, peer, status, incoming = false, connected = false }) {
    this.overlay.hidden = false;
    this.overlay.classList.toggle('connected', connected);
    $('#callTag').textContent = tag;
    $('#callName').textContent = peer?.displayName || 'Звонок';
    $('#callStatus').textContent = status;
    const av = $('#callAvatar');
    av.className = `avatar xl c-${esc(peer?.avatarColor || 'aurora')}`;
    av.innerHTML = `<span>${esc((peer?.displayName || '?')
      .trim().split(/\s+/).slice(0, 2).map((p) => [...p][0]).join('').toUpperCase())}</span>`;
    $('#incomingActions').hidden = !incoming;
    $('#callControls').hidden = incoming;
    $('#muteBtn').classList.remove('active');
    $('#speakerBtn').classList.remove('active');
  }

  hideOverlay() {
    this.overlay.hidden = true;
    this.overlay.classList.remove('connected');
  }

  setStatus(text) { $('#callStatus').textContent = text; }

  startTimer() {
    this.startedAt = Date.now();
    clearInterval(this.timer);
    const tick = () => {
      if (this.state !== 'active') return;
      $('#callStatus').textContent = fmtDuration((Date.now() - this.startedAt) / 1000);
    };
    tick();
    this.timer = setInterval(tick, 500);
  }

  /* -------------------------------- flows --------------------------------- */

  start(chat) {
    if (this.isBusy()) return toast('Уже идёт звонок');
    const peer = chat?.other;
    if (!peer) return toast('Звонки доступны в личных чатах');
    this.reset();
    this.chat = chat;
    this.peerUser = peer;
    this.direction = 'out';
    this.state = 'ringing';
    this.showOverlay({ tag: 'Исходящий звонок', peer, status: 'звоним…' });
    this.send({ type: 'call:start', chatId: chat.id, to: peer.id });
  }

  onRinging(call) {
    if (this.state !== 'ringing' || this.direction !== 'out') return;
    this.callId = call.id;
    this.setStatus('гудки…');
  }

  onUnavailable() {
    if (this.direction !== 'out') return;
    toast(STATUS_TEXT.unavailable, 'error');
    this.cleanup();
    this.hideOverlay();
  }

  onBusy() {
    if (this.direction !== 'out') return;
    toast(STATUS_TEXT.busy, 'error');
    this.cleanup();
    this.hideOverlay();
  }

  incoming(call, from) {
    if (this.isBusy()) {
      this.send({ type: 'call:decline', callId: call.id });
      return;
    }
    this.reset();
    this.callId = call.id;
    this.chat = { id: call.chatId, other: from };
    this.peerUser = from;
    this.direction = 'in';
    this.state = 'incoming';
    this.showOverlay({ tag: 'Входящий звонок', peer: from, status: 'нажмите, чтобы ответить', incoming: true });
    haptic([80, 60, 80]);
  }

  async accept() {
    if (this.state !== 'incoming') return;
    this.send({ type: 'call:accept', callId: this.callId });
    this.state = 'connecting';
    $('#incomingActions').hidden = true;
    $('#callControls').hidden = false;
    this.setStatus('соединение…');
    await this.startPeer(false);
  }

  decline() {
    if (this.callId) this.send({ type: 'call:decline', callId: this.callId });
    this.cleanup();
    this.hideOverlay();
  }

  onAccepted(call) {
    if (this.direction !== 'out') return;
    this.state = 'connecting';
    this.callId = call.id;
    this.setStatus('соединение…');
    this.startPeer(true);
  }

  async startPeer(isCaller) {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        video: false,
      });
      this.localStream = stream;
      const pc = new RTCPeerConnection(RTC_CONFIG);
      this.pc = pc;
      for (const track of stream.getAudioTracks()) pc.addTrack(track, stream);

      pc.onicecandidate = (e) => {
        if (e.candidate) this.send({ type: 'call:signal', callId: this.callId, data: { candidate: e.candidate } });
      };
      pc.ontrack = (e) => {
        this.remoteStream = e.streams[0] || new MediaStream([e.track]);
        this.audio.srcObject = this.remoteStream;
        this.audio.play().catch(() => {});
        this.markConnected();
      };
      pc.onconnectionstatechange = () => {
        if (['failed', 'closed'].includes(pc.connectionState)) {
          if (this.state === 'active') { toast('Связь прервалась', 'error'); this.hangup('ended'); }
        }
      };

      if (isCaller) {
        const offer = await pc.createOffer({ offerToReceiveAudio: true });
        await pc.setLocalDescription(offer);
        this.send({ type: 'call:signal', callId: this.callId, data: { sdp: pc.localDescription } });
      }
      this.flushCandidates();
      this.flushSignals();
    } catch (e) {
      console.error('call media error', e);
      toast(e?.name === 'NotAllowedError' ? 'Нет доступа к микрофону' : 'Не удалось включить микрофон', 'error');
      this.hangup('ended');
    }
  }

  markConnected() {
    if (this.state === 'active') return;
    this.state = 'active';
    this.overlay.classList.add('connected');
    $('#callTag').textContent = 'Звонок';
    this.setStatus('0:00');
    this.startTimer();
    haptic(12);
  }

  async onSignal(data) {
    if (!data) return;
    if (!this.pc) { this.signalQueue.push(data); return; }
    try {
      if (data.sdp) {
        await this.pc.setRemoteDescription(data.sdp);
        if (data.sdp.type === 'offer') {
          const answer = await this.pc.createAnswer();
          await this.pc.setLocalDescription(answer);
          this.send({ type: 'call:signal', callId: this.callId, data: { sdp: this.pc.localDescription } });
          this.markConnected();
        }
        this.flushCandidates();
      } else if (data.candidate) {
        if (this.pc.remoteDescription?.type) {
          await this.pc.addIceCandidate(data.candidate).catch(() => {});
        } else {
          this.pendingCandidates.push(data.candidate);
        }
      }
    } catch (e) {
      console.warn('signal error', e);
    }
  }

  flushCandidates() {
    if (!this.pc?.remoteDescription) return;
    for (const c of this.pendingCandidates.splice(0)) this.pc.addIceCandidate(c).catch(() => {});
  }

  flushSignals() {
    for (const item of this.signalQueue.splice(0)) this.onSignal(item);
  }

  toggleMute() {
    if (!this.localStream) return;
    this.muted = !this.muted;
    for (const t of this.localStream.getAudioTracks()) t.enabled = !this.muted;
    $('#muteBtn').classList.toggle('active', this.muted);
    $('#muteBtn svg use').setAttribute('href', this.muted ? '#i-mic-off' : '#i-mic');
    haptic();
  }

  async toggleSpeaker() {
    this.speaker = !this.speaker;
    $('#speakerBtn').classList.toggle('active', this.speaker);
    try {
      if (this.audio.setSinkId) {
        const devices = await navigator.mediaDevices.enumerateDevices();
        const outputs = devices.filter((d) => d.kind === 'audiooutput');
        const pick = this.speaker
          ? outputs.find((d) => /speaker|динамик/i.test(d.label)) || outputs.find((d) => d.deviceId !== 'default') || outputs[0]
          : outputs.find((d) => d.deviceId === 'default') || outputs[0];
        if (pick) await this.audio.setSinkId(pick.deviceId);
      } else {
        this.audio.volume = this.speaker ? 1 : 0.75;
      }
    } catch {}
    haptic();
  }

  hangup(reason = 'ended') {
    if (this.callId && ['ringing', 'connecting', 'active', 'incoming'].includes(this.state)) {
      this.send({ type: 'call:end', callId: this.callId, reason });
    }
    this.cleanup();
    this.hideOverlay();
  }

  onFinished({ status, duration }) {
    const wasActive = this.state !== 'idle';
    this.cleanup();
    this.hideOverlay();
    if (!wasActive) return;
    const label = STATUS_TEXT[status] || 'Звонок завершён';
    if (status === 'ended' || status === 'active') toast(`${label} · ${fmtDuration(duration)}`);
    else toast(label, status === 'missed' ? 'error' : '');
    this.onChatRefresh?.();
  }

  cleanup() {
    clearInterval(this.timer);
    this.localStream?.getTracks().forEach((t) => t.stop());
    if (this.pc) { try { this.pc.close(); } catch {} }
    this.reset();
  }
}
