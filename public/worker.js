// worker.js

let token = null;
let apiBase = '';

self.addEventListener('message', (event) => {
  const { type, payload } = event.data;

  switch (type) {
    case 'init':
      token = payload.token;
      apiBase = payload.apiBase || '';
      break;

    case 'upload':
      uploadVideo(payload.blob, payload.metadata);
      break;
  }
});

async function uploadVideo(blob, metadata) {
  const { gameId, segmentIndex } = metadata;
  const formData = new FormData();
  formData.append('video', blob, `segment_${segmentIndex}.webm`);
  formData.append('gameId', gameId);
  formData.append('segmentIndex', segmentIndex);

  try {
    const response = await fetch(`${apiBase}/api/record`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`
      },
      body: formData
    });
    if (!response.ok) {
      console.error('[Worker] Upload failed', await response.text());
    } else {
      console.log('[Worker] Segment', segmentIndex, 'uploaded');
    }
  } catch (err) {
    console.error('[Worker] Network error', err);
  }
}