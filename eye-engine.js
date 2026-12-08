/**
 * 視線認識・カメラ・音響・音声合成 共通基盤エンジン
 */
const AudioEngine = {
  ctx: null,
  init() {
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      this.ctx = new AudioCtx();
    }
  },
  playSuccess() {
    this.init();
    const now = this.ctx.currentTime;
    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();
    osc.connect(gain);
    gain.connect(this.ctx.destination);
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(523.25, now); // C5
    osc.frequency.exponentialRampToValueAtTime(1046.5, now + 0.15); // C6
    gain.gain.setValueAtTime(0.3, now);
    gain.gain.exponentialRampToValueAtTime(0.01, now + 0.4);
    osc.start(now);
    osc.stop(now + 0.45);
  }
};

const EyeEngine = {
  camera: null,
  isEyeActive: false,
  outStream: null,
  videoEl: null,
  statusEl: null,
  faceMesh: null,
  onGazeCallback: null,

  init() {
    this.videoEl = document.getElementById('webcam');
    this.statusEl = document.getElementById('status-indicator');

    this.faceMesh = new FaceMesh({
      locateFile: (file) => `https://cdn.jsdelivr.net/npm/@mediapipe/face_mesh/${file}`
    });
    this.faceMesh.setOptions({
      maxNumFaces: 1,
      refineLandmarks: true,
      minDetectionConfidence: 0.5,
      minTrackingConfidence: 0.5
    });
    this.faceMesh.onResults(this.onResults.bind(this));
  },

  speak(text) {
    if (!('speechSynthesis' in window)) return;
    window.speechSynthesis.cancel();
    const uttr = new SpeechSynthesisUtterance(text);
    uttr.lang = 'ja-JP';
    uttr.rate = 1.0;
    uttr.pitch = 1.1;
    window.speechSynthesis.speak(uttr);
  },

  async startEyeCamera(callback) {
    this.onGazeCallback = callback;
    if (this.isEyeActive) return true;
    this.stopOutCamera();

    if (!this.faceMesh) this.init();
    this.statusEl.className = 'loading';

    try {
      if (!this.camera) {
        this.camera = new Camera(this.videoEl, {
          onFrame: async () => {
            if (this.isEyeActive) {
              await this.faceMesh.send({ image: this.videoEl });
            }
          },
          facingMode: 'user',
          width: 640,
          height: 480
        });
      }
      await this.camera.start();
      this.isEyeActive = true;
      document.body.classList.add('camera-on');
      this.statusEl.className = 'active';
      return true;
    } catch (err) {
      console.error("Eye camera start error:", err);
      this.statusEl.className = '';
      alert("インカメラの起動に失敗しました。カメラ権限を確認してください。");
      return false;
    }
  },

  stopEyeCamera() {
    if (this.camera) {
      try { this.camera.stop(); } catch(e) {}
    }
    if (this.videoEl && this.videoEl.srcObject) {
      this.videoEl.srcObject.getTracks().forEach(t => t.stop());
      this.videoEl.srcObject = null;
    }
    this.isEyeActive = false;
    document.body.classList.remove('camera-on');
    if (this.statusEl) this.statusEl.className = '';
  },

  async startOutCamera(feedVideoEl) {
    this.stopEyeCamera();
    try {
      this.outStream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: false
      });
      feedVideoEl.srcObject = this.outStream;
      await feedVideoEl.play();
      return true;
    } catch (err) {
      console.error("Out camera start error:", err);
      alert("アウトカメラ（背面）の起動に失敗しました。");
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
  },

  onResults(results) {
    if (!this.isEyeActive || !results.multiFaceLandmarks || results.multiFaceLandmarks.length === 0) {
      if (this.onGazeCallback) this.onGazeCallback({ isDetected: false, x: 0, y: 0, r: 0, deg: 0 });
      return;
    }

    const landmarks = results.multiFaceLandmarks[0];
    const nose = landmarks[1];
    const leftEar = landmarks[234];
    const rightEar = landmarks[454];
    const chin = landmarks[152];
    const forehead = landmarks[10];

    const faceWidth = Math.abs(rightEar.x - leftEar.x);
    const horizontalRatio = (nose.x - leftEar.x) / faceWidth;
    const faceHeight = Math.abs(chin.y - forehead.y);
    const verticalRatio = (nose.y - forehead.y) / faceHeight;

    const rightIris = landmarks[468];
    const leftIris = landmarks[473];
    let irisH = 0.5;
    if (rightIris && leftIris) {
      const rRatio = (rightIris.x - landmarks[33].x) / (landmarks[133].x - landmarks[33].x);
      const lRatio = (leftIris.x - landmarks[362].x) / (landmarks[263].x - landmarks[362].x);
      irisH = (rRatio + lRatio) / 2;
    }

    // ユーザー視点ベクトル (x: 左マイナス/右プラス, y: 上マイナス/下プラス)
    const x = -((horizontalRatio - 0.5) * 2.2 + (irisH - 0.5) * 1.5);
    const y = (verticalRatio - 0.58) * 2.5;
    const r = Math.sqrt(x * x + y * y);

    let deg = Math.atan2(x, -y) * (180 / Math.PI);
    if (deg < 0) deg += 360;

    if (this.onGazeCallback) {
      this.onGazeCallback({ isDetected: true, x, y, r, deg });
    }
  }
};
