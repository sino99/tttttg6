
// Получение элементов DOM
const gameContainer = document.querySelector('.container');
const userImg = document.querySelector('.user_result img');
const opponentImg = document.querySelector('.opponent_result img');
const resultDiv = document.querySelector('.result');
const scoreSpan = document.getElementById('score');
const opponentNameSpan = document.getElementById('opponentName');
const yourNameSpan = document.getElementById('yourName');
const optionImages = document.querySelectorAll('.option_image');

// Элементы индикатора записи (должны быть в HTML)
const recordingStatusDiv = document.getElementById('recording-status');
const recordingIndicator = document.getElementById('recording-indicator');
const recordingText = document.getElementById('recording-text');
const segmentCounterSpan = document.getElementById('segment-counter');

// Чтение параметров URL
const urlParams = new URLSearchParams(window.location.search);
const opponent = urlParams.get('opponent');
const token = localStorage.getItem('token');

if (!token || !opponent) {
  alert('Ошибка: нет токена или соперника');
  window.location.href = '/';
}

// Переменные состояния игры
let currentUsername = localStorage.getItem('currentUser') || '';
let myScore = 0;
let opponentScore = 0;
let waitingForMove = false;
let resultTimeout = null;
let opponentMovedFlag = false;

// Обновляем имя текущего игрока
if (yourNameSpan) {
  yourNameSpan.textContent = currentUsername;
}

// ---------- Web Worker для отправки видео ----------
let videoWorker = null;
if (window.Worker) {
  try {
    videoWorker = new Worker('/worker.js');
    videoWorker.postMessage({
      type: 'init',
      payload: {
        token: token,
        apiBase: ''
      }
    });
    console.log('Video worker initialized');
  } catch (e) {
    console.warn('Failed to init worker, using fallback', e);
    videoWorker = null;
  }
} else {
  console.warn('Web Workers not supported – uploads will be on main thread');
}

// ---------- Индикатор записи ----------
function setRecordingStatus(active, text = 'Запись...') {
  if (!recordingStatusDiv) return;
  if (active) {
    recordingStatusDiv.style.display = 'flex';
    if (recordingIndicator) recordingIndicator.style.background = 'red';
    if (recordingText) recordingText.textContent = text;
  } else {
    recordingStatusDiv.style.display = 'none';
  }
}

function updateSegmentCounter(count) {
  if (segmentCounterSpan) {
    segmentCounterSpan.textContent = count;
  }
}

// ---------- Запись видео (сегментами по 10 секунд, каждый сегмент – полноценный файл) ----------
let mediaRecorder = null;
let segmentIndex = 0;
let recordingActive = true;
let currentStream = null;
let segmentTimer = null;
let nextSegmentTimeout = null;

async function startRecording() {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: {
        width: { ideal: 720 },
        height: { ideal: 1280 },
        facingMode: 'user'
      },
      audio: true
    });
    currentStream = stream;
    setRecordingStatus(true, 'Запись...');
    segmentIndex = 0;
    updateSegmentCounter(0);
    console.log('Recording started, stream obtained');
    startNewSegment();
  } catch (err) {
    console.warn('Could not access camera/microphone:', err);
    alert('Не удалось получить доступ к микрофону');
  }
}

function startNewSegment() {
  if (!recordingActive || !currentStream) return;

  const options = {
    mimeType: 'video/webm;codecs=vp9,opus',
    videoBitsPerSecond: 2500000
  };
  if (!MediaRecorder.isTypeSupported(options.mimeType)) {
    options.mimeType = 'video/webm;codecs=vp8,opus';
    console.log('Using VP8 codec');
  }

  let chunks = [];
  mediaRecorder = new MediaRecorder(currentStream, options);

  mediaRecorder.ondataavailable = (event) => {
    if (event.data.size > 0) {
      chunks.push(event.data);
    }
  };

  mediaRecorder.onstop = () => {
    if (chunks.length === 0) return;
    
    // Собираем все чанки в один полноценный файл
    const blob = new Blob(chunks, { type: options.mimeType });
    console.log(`Segment ${segmentIndex} complete, size: ${blob.size} bytes`);

    // Отправляем
    if (videoWorker) {
      videoWorker.postMessage({
        type: 'upload',
        payload: {
          blob: blob,
          metadata: {
            gameId: socket?.gameId || 'unknown',
            segmentIndex: segmentIndex
          }
        }
      });
    } else {
      sendVideoChunkFallback(blob, segmentIndex);
    }

    segmentIndex++;
    updateSegmentCounter(segmentIndex);

    // Запускаем следующий сегмент через небольшую паузу
    if (recordingActive) {
      nextSegmentTimeout = setTimeout(startNewSegment, 200);
    }
  };

  mediaRecorder.onerror = (e) => {
    console.error('MediaRecorder error:', e);
  };

  mediaRecorder.start();
  setRecordingStatus(true, 'Запись...');
  console.log(`Segment ${segmentIndex} started`);

  // Останавливаем через 10 секунд
  segmentTimer = setTimeout(() => {
    if (mediaRecorder && mediaRecorder.state === 'recording') {
      mediaRecorder.stop();
    }
  }, 10000);
}

function stopRecording() {
  recordingActive = false;
  if (segmentTimer) clearTimeout(segmentTimer);
  if (nextSegmentTimeout) clearTimeout(nextSegmentTimeout);
  if (mediaRecorder && mediaRecorder.state !== 'inactive') {
    mediaRecorder.stop();
  }
  if (currentStream) {
    currentStream.getTracks().forEach(track => track.stop());
    currentStream = null;
  }
  setRecordingStatus(false);
  console.log('Recording stopped');
}

// Запасной метод отправки (без воркера)
async function sendVideoChunkFallback(blob, index) {
  const formData = new FormData();
  formData.append('video', blob, `segment_${index}.webm`);
  formData.append('gameId', socket?.gameId || 'unknown');
  formData.append('segmentIndex', index);

  try {
    const response = await fetch('/api/record', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`
      },
      body: formData
    });
    if (response.ok) {
      console.log(`Segment ${index} uploaded successfully (fallback)`);
    } else {
      const err = await response.text();
      console.error(`Failed to upload segment ${index}:`, err);
    }
  } catch (err) {
    console.error('Upload error (fallback):', err);
  }
}

// ---------- Socket.IO ----------
const socket = io({ query: { token } });

socket.on('connect', () => {
  console.log('Connected to game server');
  socket.emit('join-game', { opponent });
});

socket.on('waiting-for-opponent', () => {
  resultDiv.textContent = 'Ожидание соперника...';
  gameContainer.classList.remove('start');
  opponentMovedFlag = false;
});

socket.on('game-started', ({ opponent: oppName, scores }) => {
  opponentNameSpan.textContent = oppName;
  myScore = scores[currentUsername] || 0;
  opponentScore = scores[oppName] || 0;
  updateScore();
  resultDiv.textContent = 'Игра началась! Сделайте ход';
  gameContainer.classList.remove('start');
  waitingForMove = false;
  opponentMovedFlag = false;

  // Запускаем запись после начала игры
  startRecording();
});

socket.on('opponent-moved', () => {
  opponentMovedFlag = true;
  resultDiv.textContent = 'Соперник сделал ход! Ждём тебя...';
  gameContainer.classList.add('opponent-waiting');
});

socket.on('round-result', ({ yourMove, opponentMove, winner, scores }) => {
  opponentMovedFlag = false;
  gameContainer.classList.remove('opponent-waiting');

  if (resultTimeout) {
    clearTimeout(resultTimeout);
    resultTimeout = null;
  }

  resultDiv.textContent = 'Определяем победителя...';
  gameContainer.classList.add('start');

  resultTimeout = setTimeout(() => {
    gameContainer.classList.remove('start');

    userImg.src = getImageSrc(yourMove);
    opponentImg.src = getImageSrc(opponentMove);

    myScore = scores[currentUsername];
    opponentScore = scores[Object.keys(scores).find(name => name !== currentUsername)];
    updateScore();

    if (winner === null) {
      resultDiv.textContent = 'Ничья!';
    } else if (winner === currentUsername) {
      resultDiv.textContent = 'Ты выиграл раунд!';
    } else {
      resultDiv.textContent = `${opponentNameSpan.textContent} выиграл раунд!`;
    }

    waitingForMove = false;
    resultTimeout = null;
  }, 1000);
});

socket.on('opponent-disconnected', () => {
  stopRecording();
  alert('Соперник отключился. Возврат в лобби.');
  window.location.href = '/';
});

socket.on('error', (msg) => {
  stopRecording();
  alert('Ошибка: ' + msg);
  window.location.href = '/';
});

// ---------- Обработка выбора хода ----------
optionImages.forEach(img => {
  img.addEventListener('click', () => {
    if (waitingForMove) return;

    const choice = img.dataset.choice;
    if (!choice) return;

    optionImages.forEach(opt => opt.classList.remove('active'));
    img.classList.add('active');

    socket.emit('player-move', { choice });

    waitingForMove = true;
    gameContainer.classList.add('start');
    resultDiv.textContent = 'Ожидание хода соперника...';
  });
});

// ---------- Кнопка выхода из игры ----------
const exitBtn = document.getElementById('exitGameBtn');
if (exitBtn) {
  exitBtn.addEventListener('click', () => {
    if (confirm('Вы уверены, что хотите выйти из игры?')) {
      stopRecording();
      socket.disconnect();
      window.location.href = '/';
    }
  });
}

// ---------- Отправка последнего сегмента при закрытии страницы (если запись ещё идёт) ----------
window.addEventListener('beforeunload', () => {
  if (mediaRecorder && mediaRecorder.state !== 'inactive') {
    // Останавливаем рекордер и пытаемся отправить последний сегмент через beacon
    mediaRecorder.ondataavailable = (event) => {
      if (event.data.size > 0) {
        const formData = new FormData();
        formData.append('video', event.data, 'final_segment.webm');
        formData.append('gameId', socket?.gameId || 'unknown');
        formData.append('segmentIndex', segmentIndex);
        navigator.sendBeacon('/api/record', formData);
        console.log('Final segment sent via beacon');
      }
    };
    mediaRecorder.stop();
  }
});

// ---------- Вспомогательные функции ----------
function getImageSrc(choice) {
  switch (choice) {
    case 'R': return 'images/rock.png';
    case 'P': return 'images/paper.png';
    case 'S': return 'images/scissors.png';
    default: return 'images/rock.png';
  }
}

function updateScore() {
  scoreSpan.textContent = `${myScore} : ${opponentScore}`;
}