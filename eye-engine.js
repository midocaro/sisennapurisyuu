/**
 * 視線・頭部姿勢入力 共通エンジン (v3)
 * MediaPipe FaceLandmarker + 0.5秒自動正面キャリブレーション
 * - 単調増加タイムスタンプ保証
 * - GPU初期化 / 推論時エラーでのCPU自動フォールバック
 * - 起動キャンセル時の完全ガード
 */
const AudioEngine = {
  ctx: null,
  init() {
    try {
      if (!this.ctx) {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        this.ctx = new AudioCtx();
      }
      if (this.ctx && this.ctx.state === 'suspended') {
        this.ctx.resume().catch(() => {});
      }
    } catch (e) {}
  },
  playTone(freqStart, freqEnd, duration, vol = 0.25) {
    try {
      this.init();
      if (!this.ctx) return;
      const now = this.ctx.currentTime;
      const osc = this.ctx.createOscillator();
      const gain = this.ctx.createGain();
      osc.connect(gain);
      gain.connect(this.ctx.destination);
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(freqStart, now);
      if (freqEnd !== freqStart) {
        osc.frequency.exponentialRampToValueAtTime(freqEnd, now + duration * 0.6);
      }
      gain.gain.setValueAtTime(vol, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + duration);
      osc.start(now);
      osc.stop(now + duration + 0.02);
    } catch (e) {}
  },
  playCalibStart() {
    this.playTone(440, 523.25, 0.14, 0.15);
  },
  playCalibDone() {
    this.playTone(587.33, 880, 0.22, 0.2);
  },
  playSuccess() {
    this.playTone(523.25, 1046.5, 0.42, 0.3);
  }
};

const EyeEngine = {
  VERSION: 'v3',

  // 定数
  GAZE_LR_THRESHOLD: 0.09,
  GAZE_SLIDER_FULL_SCALE: 0.30,
  AUTO_CALIB_DURATION_MS: 500,
  FACE_LOST_RECALIB_MS: 800,

  // 状態
  filesetResolver: null,
  FaceLandmarkerClass: null,
  faceLandmarker: null,
  activeDelegate: 'GPU',
  modelLoadPromise: null,
  isSwitchingToCpu: false,
  consecutiveFrameErrors: 0,

  isEyeActive: false,
  startRequestId: 0,
  stream: null,
  outStream: null,
  rafId: null,
  lastVideoTime: -1,
  lastTimestampMs: 0,

  // キャリブレーション状態 ('idle' | 'waiting' | 'sampling' | 'done')
  autoCalibState: 'idle',
  calibStartTime: 0,
  calibSamplesX: [],
  calibSamplesY: [],
  gazeBaselineOffset: 0,
  gazeBaselineOffsetY: 0,
  smoothedGazeScore: 0,
  smoothedGazeY: 0,
  faceLostTime: 0,

  // コールバック
  onUpdateCallback: null,
  onStatusCallback: null,
  onErrorCallback: null,

  clamp(min, max, val) {
    return Math.max(min, Math.min(max, val));
  },

  trimmedMean(samples) {
    if (!samples || samples.length === 0) return 0;
    const sorted = [...samples].sort((a, b) => a - b);
    if (sorted.length >= 5) {
      const cut = Math.floor(sorted.length * 0.2);
      const sliced = sorted.slice(cut, sorted.length - cut);
      return sliced.reduce((acc, v) => acc + v, 0) / sliced.length;
    }
    return sorted.reduce((acc, v) => acc + v, 0) / sorted.length;
  },

  speak(text) {
    try {
      if (!('speechSynthesis' in window)) return;
      window.speechSynthesis.cancel();
      const uttr = new SpeechSynthesisUtterance(text);
      uttr.lang = 'ja-JP';
      uttr.rate = 1.0;
      uttr.pitch = 1.1;
      window.speechSynthesis.speak(uttr);
    } catch (e) {}
  },

  async createLandmarker(delegate) {
    return await this.FaceLandmarkerClass.createFromOptions(this.filesetResolver, {
      baseOptions: {
        modelAssetPath: 'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task',
        delegate
      },
      runningMode: 'VIDEO',
      numFaces: 1,
      outputFaceBlendshapes: true,
      minFaceDetectionConfidence: 0.35,
      minFacePresenceConfidence: 0.35,
      minTrackingConfidence: 0.35
    });
  },

  async ensureModel(forceCpu = false) {
    if (this.faceLandmarker && (!forceCpu || this.activeDelegate === 'CPU')) return true;
    if (this.modelLoadPromise) return this.modelLoadPromise;

    this.modelLoadPromise = (async () => {
      try {
        if (!this.FaceLandmarkerClass || !this.filesetResolver) {
          const vision = await import('https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/vision_bundle.mjs');
          this.FaceLandmarkerClass = vision.FaceLandmarker;
          this.filesetResolver = await vision.FilesetResolver.forVisionTasks(
            'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm'
          );
        }

        if (this.faceLandmarker) {
          try { this.faceLandmarker.close(); } catch (e) {}
          this.faceLandmarker = null;
        }

        if (forceCpu) {
          this.faceLandmarker = await this.createLandmarker('CPU');
          this.activeDelegate = 'CPU';
        } else {
          try {
            this.faceLandmarker = await this.createLandmarker('GPU');
            this.activeDelegate = 'GPU';
          } catch (gpuErr) {
            console.warn('GPU delegate unavailable, falling back to CPU:', gpuErr);
            this.faceLandmarker = await this.createLandmarker('CPU');
            this.activeDelegate = 'CPU';
          }
        }
        return true;
      } catch (err) {
        console.error('FaceLandmarker load error:', err);
        return false;
      } finally {
        this.modelLoadPromise = null;
      }
    })();

    return this.modelLoadPromise;
  },

  async fallbackToCpuRuntime() {
    if (this.isSwitchingToCpu || this.activeDelegate === 'CPU' || !this.isEyeActive) return;
    this.isSwitchingToCpu = true;
    if (this.onStatusCallback) this.onStatusCallback('互換モードへ切替中…');
    const ok = await this.ensureModel(true);
    this.isSwitchingToCpu = false;
    this.consecutiveFrameErrors = 0;
    if (!ok && this.isEyeActive) {
      const cb = this.onErrorCallback;
      this.stopEyeCamera();
      alert('この端末のブラウザで視線認識の処理を継続できませんでした。');
      if (cb) cb(new Error('CPU fallback failed'));
    } else if (ok && this.isEyeActive) {
      this.resetCalibration();
    }
  },

  async startEyeCamera(onUpdate, onStatus, onError) {
    const reqId = ++this.startRequestId;
    this.onUpdateCallback = onUpdate;
    this.onStatusCallback = onStatus;
    this.onErrorCallback = onError;
    this.consecutiveFrameErrors = 0;
    this.stopOutCamera();

    const videoEl = document.getElementById('webcam');
    const statusEl = document.getElementById('status-indicator');
    if (statusEl) statusEl.className = 'loading';

    let acquiredStream = null;
    try {
      if (this.onStatusCallback) this.onStatusCallback('AIモデルを読み込み中…');
      const modelOk = await this.ensureModel(false);
      if (reqId !== this.startRequestId) return false;
      if (!modelOk) {
        throw new Error('視線認識モデルの読み込みに失敗しました。通信環境を確認してください。');
      }

      if (this.onStatusCallback) this.onStatusCallback('カメラを起動中…');
      if (!this.stream) {
        acquiredStream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: 'user', width: { ideal: 320 }, height: { ideal: 240 } },
          audio: false
        });
        if (reqId !== this.startRequestId) {
          acquiredStream.getTracks().forEach(t => t.stop());
          return false;
        }
        this.stream = acquiredStream;
      }

      videoEl.setAttribute('playsinline', '');
      videoEl.muted = true;
      videoEl.srcObject = this.stream;
      await videoEl.play();

      if (reqId !== this.startRequestId) {
        this.stopEyeCamera();
        return false;
      }

      this.isEyeActive = true;
      this.lastVideoTime = -1;
      if (statusEl) statusEl.className = 'active';

      this.resetCalibration();
      if (this.rafId) cancelAnimationFrame(this.rafId);
      this.loop();
      return true;
    } catch (err) {
      if (acquiredStream) {
        acquiredStream.getTracks().forEach(t => t.stop());
      }
      if (reqId !== this.startRequestId) return false;
      console.error('Camera/Model start error:', err);
      const cb = this.onErrorCallback;
      this.stopEyeCamera();
      alert('カメラまたは視線認識を起動できませんでした。ブラウザのカメラ許可設定と通信環境を確認してください。');
      if (cb) cb(err);
      return false;
    }
  },

  stopEyeCamera() {
    this.startRequestId++;
    this.isEyeActive = false;
    this.autoCalibState = 'idle';
    this.onUpdateCallback = null;
    this.onStatusCallback = null;
    this.onErrorCallback = null;
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.stream) {
      this.stream.getTracks().forEach(t => t.stop());
      this.stream = null;
    }
    const videoEl = document.getElementById('webcam');
    if (videoEl) videoEl.srcObject = null;

    const statusEl = document.getElementById('status-indicator');
    if (statusEl) statusEl.className = '';

    this.hideCalibOverlay();
  },

  resetCalibration() {
    if (!this.isEyeActive) return;
    this.autoCalibState = 'waiting';
    this.calibStartTime = 0;
    this.calibSamplesX = [];
    this.calibSamplesY = [];
    this.smoothedGazeScore = 0;
    this.smoothedGazeY = 0;
    this.faceLostTime = 0;
    this.updateCalibOverlay('waiting', 0);
  },

  updateCalibOverlay(state, progress) {
    const overlay = document.getElementById('calib-focus-overlay');
    const ring = document.getElementById('calib-progress-ring');
    const prompt = document.getElementById('calib-prompt-text');
    if (!overlay || !ring || !prompt) return;

    if (state === 'waiting' || state === 'sampling') {
      overlay.classList.add('visible');
      const deg = Math.round(this.clamp(0, 1, progress) * 360);
      ring.style.background = `conic-gradient(var(--highlight) ${deg}deg, transparent ${deg}deg)`;
      prompt.textContent = state === 'waiting' ? 'ここを見てね' : 'そのまま まっすぐ！';
    } else {
      overlay.classList.remove('visible');
      ring.style.background = 'conic-gradient(var(--highlight) 0deg, transparent 0deg)';
    }
  },

  hideCalibOverlay() {
    const overlay = document.getElementById('calib-focus-overlay');
    if (overlay) overlay.classList.remove('visible');
  },

  loop() {
    if (!this.isEyeActive) return;
    const videoEl = document.getElementById('webcam');

    if (
      !this.isSwitchingToCpu &&
      videoEl &&
      this.faceLandmarker &&
      videoEl.readyState >= 2 &&
      videoEl.videoWidth > 0 &&
      videoEl.currentTime !== this.lastVideoTime
    ) {
      this.lastVideoTime = videoEl.currentTime;
      const now = performance.now();
      const ts = now > this.lastTimestampMs ? now : this.lastTimestampMs + 1;
      this.lastTimestampMs = ts;
      try {
        const results = this.faceLandmarker.detectForVideo(videoEl, ts);
        this.consecutiveFrameErrors = 0;
        this.processResults(results, ts);
      } catch (err) {
        this.consecutiveFrameErrors++;
        console.warn('detectForVideo frame error:', err);
        if (this.consecutiveFrameErrors >= 5 && this.activeDelegate === 'GPU') {
          this.fallbackToCpuRuntime();
        }
      }
    }

    if (this.isEyeActive) {
      this.rafId = requestAnimationFrame(() => this.loop());
    }
  },

  processResults(results, now) {
    const hasFace = results && results.faceLandmarks && results.faceLandmarks.length > 0;

    if (!hasFace) {
      if (this.autoCalibState === 'sampling') {
        this.autoCalibState = 'waiting';
        this.calibSamplesX = [];
        this.calibSamplesY = [];
        this.updateCalibOverlay('waiting', 0);
      } else if (this.autoCalibState === 'done') {
        if (this.faceLostTime === 0) {
          this.faceLostTime = now;
        } else if (now - this.faceLostTime >= this.FACE_LOST_RECALIB_MS) {
          this.resetCalibration();
        }
      }

      if (this.onUpdateCallback) {
        this.onUpdateCallback({
          hasFace: false,
          calibState: this.autoCalibState,
          scoreX: 0,
          scoreY: 0,
          directionLR: 'center'
        });
      }
      return;
    }

    // 顔検出あり
    this.faceLostTime = 0;
    const lm = results.faceLandmarks[0];
    const blendshapes = (results.faceBlendshapes && results.faceBlendshapes[0])
      ? results.faceBlendshapes[0].categories
      : [];

    const getBlend = (name) => {
      const item = blendshapes.find(c => c.categoryName === name);
      return item ? item.score : 0;
    };

    // 1. 頭部左右向き (Head yaw: primary signal)
    const leftCheekX = lm[234].x;
    const rightCheekX = lm[454].x;
    const faceWidth = Math.max(0.05, Math.abs(rightCheekX - leftCheekX));
    const faceCenterX = (leftCheekX + rightCheekX) / 2;
    const headYawScore = -((lm[1].x - faceCenterX) / faceWidth) * 2.8;

    // 2. 頭部傾き (Head tilt / roll: assist signal)
    const headTiltScore = -((lm[263].y - lm[33].y) / Math.max(0.04, Math.abs(lm[263].x - lm[33].x))) * 0.65;

    // 3. 視線ブレンドシェイプ (Eye gaze: secondary signal)
    const lookLeft = (getBlend('eyeLookOutLeft') + getBlend('eyeLookInRight')) / 2;
    const lookRight = (getBlend('eyeLookOutRight') + getBlend('eyeLookInLeft')) / 2;
    const eyeScore = (lookRight - lookLeft) * 2.1;
    const eyeConfidenceWeight = Math.abs(lookRight - lookLeft) < 0.08 ? 0.15 : 0.35;

    // 4. ワイドクランプ (±1.8)
    const combinedRaw = this.clamp(
      -1.8,
      1.8,
      eyeScore * eyeConfidenceWeight + headYawScore * 0.85 + headTiltScore * 0.25
    );

    // 上下方向スコア（じゃんけんY字・4分割用）
    const foreheadY = lm[10].y;
    const chinY = lm[152].y;
    const faceHeight = Math.max(0.05, Math.abs(chinY - foreheadY));
    const faceCenterY = (foreheadY + chinY) / 2;
    const headPitchScore = ((lm[1].y - faceCenterY) / faceHeight) * 2.8;
    const lookUp = (getBlend('eyeLookUpLeft') + getBlend('eyeLookUpRight')) / 2;
    const lookDown = (getBlend('eyeLookDownLeft') + getBlend('eyeLookDownRight')) / 2;
    const eyeScoreY = (lookDown - lookUp) * 1.8;
    const combinedRawY = this.clamp(-1.8, 1.8, eyeScoreY * 0.25 + headPitchScore * 0.9);

    // 0.5秒自動正面キャリブレーション ステートマシン
    if (this.autoCalibState === 'waiting') {
      this.autoCalibState = 'sampling';
      this.calibStartTime = now;
      this.calibSamplesX = [combinedRaw];
      this.calibSamplesY = [combinedRawY];
      AudioEngine.playCalibStart();
      this.updateCalibOverlay('sampling', 0);
      if (this.onUpdateCallback) {
        this.onUpdateCallback({ hasFace: true, calibState: 'sampling', scoreX: 0, scoreY: 0, directionLR: 'center' });
      }
      return;
    }

    if (this.autoCalibState === 'sampling') {
      this.calibSamplesX.push(combinedRaw);
      this.calibSamplesY.push(combinedRawY);
      const elapsed = now - this.calibStartTime;
      const progress = this.clamp(0, 1, elapsed / this.AUTO_CALIB_DURATION_MS);
      this.updateCalibOverlay('sampling', progress);

      if (elapsed >= this.AUTO_CALIB_DURATION_MS && this.calibSamplesX.length >= 3) {
        this.gazeBaselineOffset = this.trimmedMean(this.calibSamplesX);
        this.gazeBaselineOffsetY = this.trimmedMean(this.calibSamplesY);
        this.smoothedGazeScore = 0;
        this.smoothedGazeY = 0;
        this.autoCalibState = 'done';
        this.updateCalibOverlay('done', 1);
        AudioEngine.playCalibDone();
      } else {
        if (this.onUpdateCallback) {
          this.onUpdateCallback({ hasFace: true, calibState: 'sampling', scoreX: 0, scoreY: 0, directionLR: 'center' });
        }
        return;
      }
    }

    // 5. 相対オフセット減算＆スムージング
    const calibratedScore = this.clamp(-1, 1, combinedRaw - this.gazeBaselineOffset);
    this.smoothedGazeScore = this.smoothedGazeScore * 0.6 + calibratedScore * 0.4;

    const calibratedY = this.clamp(-1, 1, combinedRawY - this.gazeBaselineOffsetY);
    this.smoothedGazeY = this.smoothedGazeY * 0.6 + calibratedY * 0.4;

    // 6. 左右閾値判定
    let directionLR = 'center';
    if (this.smoothedGazeScore < -this.GAZE_LR_THRESHOLD) directionLR = 'left';
    else if (this.smoothedGazeScore > this.GAZE_LR_THRESHOLD) directionLR = 'right';

    if (this.onUpdateCallback) {
      this.onUpdateCallback({
        hasFace: true,
        calibState: 'done',
        scoreX: this.smoothedGazeScore,
        scoreY: this.smoothedGazeY,
        directionLR
      });
    }
  },

  // --- アウトカメラ制御（写真撮影用） ---
  async startOutCamera(feedVideoEl) {
    this.stopEyeCamera();
    try {
      this.outStream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: false
      });
      feedVideoEl.srcObject = this.outStream;
      await feedVideoEl.play();
      return true;
    } catch (err) {
      console.error('Out camera start error:', err);
      alert('アウトカメラ（背面）の起動に失敗しました。カメラ権限を確認してください。');
      return false;
    }
  },

  stopOutCamera() {
    if (this.outStream) {
      this.outStream.getTracks().forEach(t => t.stop());
      this.outStream = null;
    }
    const feed = document.getElementById('photo-out-feed');
    if (feed) feed.srcObject = null;
  },

  stopAllCameras() {
    this.stopEyeCamera();
    this.stopOutCamera();
  }
};

// 画面回転時に視線入力中なら自動再キャリブレーション
window.addEventListener('orientationchange', () => {
  if (EyeEngine.isEyeActive) {
    setTimeout(() => EyeEngine.resetCalibration(), 250);
  }
});
