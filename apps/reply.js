/**
 * 視線で返事アプリ（はい・いいえ / 〇× / 右左 / じゃんけん / 写真）
 */
const ReplyApp = {
  currentMode: null,
  currentTargetZone: 'NEUTRAL',
  dwellStart: 0,
  DWELL_TIME_MS: 2000,
  isLocked: false,
  photosList: [],

  openMenu() {
    AudioEngine.init();
    AppRouter.showScreen('reply-menu-screen');
  },

  async startMode(mode) {
    AudioEngine.init();
    this.currentMode = mode;
    this.buildPlayUI(mode);
    AppRouter.showScreen('play-screen');
    await EyeEngine.startEyeCamera(this.handleGaze.bind(this));
  },

  stop() {
    this.currentMode = null;
    this.isLocked = false;
    this.currentTargetZone = 'NEUTRAL';
    this.updateUIFocus(null, 0);
    EyeEngine.stopAllCameras();
  },

  // 視線エンジンからの毎フレーム座標受け取り
  handleGaze(gaze) {
    if (!gaze.isDetected) {
      this.setGazeZone('NEUTRAL');
      return;
    }

    const { x, y, r, deg } = gaze;
    let detected = 'NEUTRAL';

    if (this.currentMode === 'JANKEN' || (this.currentMode === 'PHOTO' && this.photosList.length === 3)) {
      // Y字3分割判定
      if (r < 0.13) {
        detected = 'NEUTRAL';
      } else {
        if (deg >= 300 || deg < 60) detected = 'TOP';
        else if (deg >= 60 && deg < 180) detected = 'RIGHT';
        else detected = 'LEFT';
      }
    } else if (this.currentMode === 'PHOTO' && this.photosList.length >= 4) {
      // 写真4分割
      const H_DEAD = 0.08;
      if (x < -H_DEAD && y < 0) detected = 'ZONE_0';
      else if (x > H_DEAD && y < 0) detected = 'ZONE_1';
      else if (x < -H_DEAD && y > 0) detected = 'ZONE_2';
      else if (x > H_DEAD && y > 0) detected = 'ZONE_3';
    } else {
      // 左右2分割
      const H_DEADZONE = 0.10;
      if (x < -H_DEADZONE) detected = 'LEFT';
      else if (x > H_DEADZONE) detected = 'RIGHT';
    }

    this.setGazeZone(detected);
  },

  setGazeZone(zone) {
    if (this.isLocked) return;

    const neutralEl = document.querySelector('.neutral-center-circle');
    if (neutralEl) {
      if (zone === 'NEUTRAL') neutralEl.classList.add('active-neutral');
      else neutralEl.classList.remove('active-neutral');
    }

    if (zone === 'NEUTRAL') {
      this.currentTargetZone = 'NEUTRAL';
      this.dwellStart = 0;
      this.updateUIFocus(null, 0);
      return;
    }

    if (zone !== this.currentTargetZone) {
      this.currentTargetZone = zone;
      this.dwellStart = performance.now();
    }

    const elapsed = performance.now() - this.dwellStart;
    const progress = Math.min(1.0, elapsed / this.DWELL_TIME_MS);

    this.updateUIFocus(zone, progress);

    if (progress >= 1.0) {
      this.triggerSelection(zone);
    }
  },

  updateUIFocus(zone, progress) {
    const targets = document.querySelectorAll('.target-box, .janken-sector');
    targets.forEach(box => {
      const boxZone = box.dataset.zone;
      const dwellBar = box.querySelector('.dwell-bar, .dwell-bar-bottom');

      if (boxZone === zone && progress > 0) {
        box.classList.add('focused');
        if (dwellBar) dwellBar.style.width = (progress * 100) + '%';
      } else {
        box.classList.remove('focused');
        if (dwellBar) dwellBar.style.width = '0%';
      }
    });
  },

  triggerSelection(zone) {
    const selectedBox = document.querySelector(`[data-zone="${zone}"]`);
    if (!selectedBox) return;

    this.isLocked = true;
    selectedBox.classList.add('triggered');
    AudioEngine.playSuccess();

    const speech = selectedBox.dataset.speech;
    if (speech) {
      EyeEngine.speak(speech);
    }

    setTimeout(() => {
      selectedBox.classList.remove('triggered');
      this.dwellStart = 0;
      this.currentTargetZone = 'NEUTRAL';
      this.updateUIFocus(null, 0);

      if (['YESNO', 'OX', 'JANKEN'].includes(this.currentMode)) {
        this.buildPlayUI(this.currentMode);
      }
      this.isLocked = false;
    }, 1600);
  },

  buildPlayUI(mode) {
    const container = document.getElementById('targets-container');
    container.innerHTML = '';
    container.className = '';

    if (mode === 'YESNO') {
      container.className = 'layout-split-2';
      const arr = [
        { text: 'はい', speech: 'はい', color: '#22c55e' },
        { text: 'いいえ', speech: 'いいえ', color: '#ef4444' }
      ];
      const items = Math.random() < 0.5 ? arr : [arr[1], arr[0]];
      this.renderStandardBox(container, items[0], 'LEFT');
      this.renderStandardBox(container, items[1], 'RIGHT');

    } else if (mode === 'OX') {
      container.className = 'layout-split-2';
      const arr = [
        { text: '〇', speech: 'まる', color: '#ef4444' },
        { text: '×', speech: 'ばつ', color: '#3b82f6' }
      ];
      const items = Math.random() < 0.5 ? arr : [arr[1], arr[0]];
      this.renderStandardBox(container, items[0], 'LEFT');
      this.renderStandardBox(container, items[1], 'RIGHT');

    } else if (mode === 'LEFTRIGHT') {
      container.className = 'layout-split-2';
      this.renderStandardBox(container, { text: '左', speech: 'ひだり', color: '#38bdf8' }, 'LEFT');
      this.renderStandardBox(container, { text: '右', speech: 'みぎ', color: '#f59e0b' }, 'RIGHT');

    } else if (mode === 'JANKEN') {
      this.renderJankenUI(container);

    } else if (mode === 'PHOTO') {
      this.renderPhotoPlayUI(container);
    }
  },

  renderStandardBox(parent, data, zone) {
    const box = document.createElement('div');
    box.className = 'target-box';
    box.dataset.zone = zone;
    if (data.speech) box.dataset.speech = data.speech;
    if (data.color) box.style.color = data.color;

    if (data.imgSrc) {
      const img = document.createElement('img');
      img.src = data.imgSrc;
      box.appendChild(img);
    } else {
      box.textContent = data.text;
    }

    const bar = document.createElement('div');
    bar.className = 'dwell-bar-bottom';
    box.appendChild(bar);
    parent.appendChild(box);
  },

  renderJankenUI(container) {
    const wrap = document.createElement('div');
    wrap.className = 'janken-container';

    const hands = [
      { text: '✊ グー', speech: 'グー', color: '#ef4444' },
      { text: '✌ チョキ', speech: 'チョキ', color: '#eab308' },
      { text: '✋ パー', speech: 'パー', color: '#38bdf8' }
    ].sort(() => Math.random() - 0.5);

    const zones = ['TOP', 'LEFT', 'RIGHT'];
    zones.forEach((z, i) => {
      const sector = document.createElement('div');
      sector.className = 'janken-sector';
      sector.dataset.zone = z;
      sector.dataset.speech = hands[i].speech;

      const card = document.createElement('div');
      card.className = 'janken-content-card';
      card.style.color = hands[i].color;
      card.innerHTML = `
        <div>${hands[i].text}</div>
        <div class="dwell-bar-wrap"><div class="dwell-bar"></div></div>
      `;
      sector.appendChild(card);
      wrap.appendChild(sector);
    });

    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("class", "janken-lines");
    svg.setAttribute("viewBox", "0 0 100 100");
    svg.setAttribute("preserveAspectRatio", "none");
    svg.innerHTML = `
      <line x1="50" y1="50" x2="0" y2="0" stroke="#475569" stroke-width="0.8" />
      <line x1="50" y1="50" x2="100" y2="0" stroke="#475569" stroke-width="0.8" />
      <line x1="50" y1="50" x2="50" y2="100" stroke="#475569" stroke-width="0.8" />
    `;
    wrap.appendChild(svg);

    const neutralCircle = document.createElement('div');
    neutralCircle.className = 'neutral-center-circle';
    neutralCircle.innerHTML = `<span>たいき</span>`;
    wrap.appendChild(neutralCircle);

    container.appendChild(wrap);
  },

  // --- 写真モード ---
  async openPhotoSetup() {
    AudioEngine.init();
    AppRouter.showScreen('photo-setup-screen');
    const feed = document.getElementById('photo-out-feed');
    await EyeEngine.startOutCamera(feed);
    this.updatePhotoTray();
  },

  snapPhoto() {
    if (this.photosList.length >= 10) {
      alert("登録できる写真は最大10枚までです。");
      return;
    }
    const feed = document.getElementById('photo-out-feed');
    const canvas = document.createElement('canvas');
    canvas.width = feed.videoWidth || 1280;
    canvas.height = feed.videoHeight || 720;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(feed, 0, 0, canvas.width, canvas.height);
    const dataUrl = canvas.toDataURL('image/jpeg', 0.85);

    this.photosList.push(dataUrl);
    this.updatePhotoTray();
  },

  deletePhoto(index) {
    this.photosList.splice(index, 1);
    this.updatePhotoTray();
  },

  updatePhotoTray() {
    const tray = document.getElementById('photo-tray');
    const countInfo = document.getElementById('photo-count-info');
    const playBtn = document.getElementById('btn-play-photo');
    tray.innerHTML = '';

    this.photosList.forEach((src, idx) => {
      const card = document.createElement('div');
      card.className = 'photo-thumb-card';
      card.innerHTML = `
        <img src="${src}">
        <button class="delete-thumb" onclick="ReplyApp.deletePhoto(${idx})">×</button>
      `;
      tray.appendChild(card);
    });

    countInfo.textContent = `現在: ${this.photosList.length}枚 / 最大10枚（最低2枚必要）`;
    playBtn.disabled = this.photosList.length < 2;
  },

  async startPhotoMode() {
    if (this.photosList.length < 2) return;
    EyeEngine.stopOutCamera();
    this.currentMode = 'PHOTO';
    this.buildPlayUI('PHOTO');
    AppRouter.showScreen('play-screen');
    await EyeEngine.startEyeCamera(this.handleGaze.bind(this));
  },

  renderPhotoPlayUI(container) {
    const count = this.photosList.length;
    if (count === 2) {
      container.className = 'layout-split-2';
      this.renderStandardBox(container, { imgSrc: this.photosList[0] }, 'LEFT');
      this.renderStandardBox(container, { imgSrc: this.photosList[1] }, 'RIGHT');
    } else if (count === 3) {
      const wrap = document.createElement('div');
      wrap.className = 'janken-container';
      const zones = ['TOP', 'LEFT', 'RIGHT'];
      zones.forEach((z, i) => {
        const sector = document.createElement('div');
        sector.className = 'janken-sector';
        sector.dataset.zone = z;
        const card = document.createElement('div');
        card.className = 'janken-content-card';
        card.innerHTML = `
          <img src="${this.photosList[i]}" style="width:clamp(100px, 16dvw, 180px);height:clamp(70px, 12dvh, 120px);object-fit:cover;border-radius:8px;">
          <div class="dwell-bar-wrap"><div class="dwell-bar"></div></div>
        `;
        sector.appendChild(card);
        wrap.appendChild(sector);
      });
      const neutralCircle = document.createElement('div');
      neutralCircle.className = 'neutral-center-circle';
      neutralCircle.innerHTML = `<span>たいき</span>`;
      wrap.appendChild(neutralCircle);
      container.appendChild(wrap);
    } else if (count === 4) {
      container.className = 'layout-grid-4';
      for (let i = 0; i < 4; i++) {
        this.renderStandardBox(container, { imgSrc: this.photosList[i] }, `ZONE_${i}`);
      }
    } else {
      container.className = 'layout-grid-6';
      this.photosList.forEach((src, i) => {
        this.renderStandardBox(container, { imgSrc: src }, `ZONE_${i}`);
      });
    }
  }
};
