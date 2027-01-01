import { FFmpeg } from '@ffmpeg/ffmpeg';
import { toBlobURL } from '@ffmpeg/util';
import JSZip from 'jszip';
import './style.css';

const $ = id => document.getElementById(id);
const ffmpeg = new FFmpeg();
ffmpeg.on('log', ({ message }) => console.log(message));
let selectedFile = null;
let outputs = [];
let engineReady = false;

const drop = $('drop');
const fileInput = $('file');


// Stop the browser from opening a dropped video in a new tab.
function getDuration(file) {
  return new Promise((resolve, reject) => {
    const video = document.createElement('video');
    const url = URL.createObjectURL(file);

    video.preload = 'metadata';

    video.onloadedmetadata = () => {
      const duration = video.duration;
      URL.revokeObjectURL(url);
      resolve(duration);
    };

    video.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('Unable to read video metadata. Try an MP4 video.'));
    };

    video.src = url;
  });
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');

  link.href = url;
  link.download = filename;

  document.body.appendChild(link);
  link.click();
  link.remove();

  setTimeout(() => URL.revokeObjectURL(url), 10 * 60 * 1000);
}

for (const type of ['dragenter','dragover','dragleave','drop']) {
  window.addEventListener(type, event => {
    event.preventDefault();
    event.stopPropagation();
  });
}
for (const type of ['dragenter','dragover']) {
  drop.addEventListener(type, event => {
    event.preventDefault();
    event.stopPropagation();
    drop.classList.add('drag');
  });
}
for (const type of ['dragleave','drop']) {
  drop.addEventListener(type, event => {
    event.preventDefault();
    event.stopPropagation();
    drop.classList.remove('drag');
  });
}
drop.addEventListener('drop', event => {
  const files = [...(event.dataTransfer?.files || [])];
  const video = files.find(file => file.type.startsWith('video/') || /\.(mp4|mov|m4v|webm|mkv|avi)$/i.test(file.name));
  if (video) useFile(video);
  else showError('Drop a supported video file: MP4, MOV, WebM, MKV or AVI.');
});
fileInput.addEventListener('change', () => {
  if (fileInput.files?.[0]) useFile(fileInput.files[0]);
});
$('length').addEventListener('change', () => {
  $('customWrap').hidden = $('length').value !== 'custom';
});

function useFile(file) {
  if (!(file.type.startsWith('video/') || /\.(mp4|mov|m4v|webm|mkv|avi)$/i.test(file.name))) {
    showError('Please choose a supported video file.');
    return;
  }
  selectedFile = file;
  $('fileInfo').style.display = 'block';
  $('fileInfo').textContent = `${file.name} • ${(file.size / 1048576).toFixed(1)} MB`;
  $('start').disabled = false;
  $('error').textContent = '';
  $('results').hidden = true;
}
function showError(message) { $('error').textContent = message; }
function setProgress(percent, message) {
  $('status').hidden = false;
  $('statusText').textContent = message;
  $('percent').textContent = `${Math.round(percent)}%`;
  $('fill').style.width = `${percent}%`;
}
function safeName(name) {
  return name.replace(/\.[^.]+$/, '').replace(/[^a-z0-9_-]+/gi, '_').slice(0, 60) || 'video';
}
function getClipLength() {
  const seconds = $('length').value === 'custom' ? Number($('customLength').value) : Number($('length').value);
  if (!Number.isFinite(seconds) || seconds < 5 || seconds > 3600) throw new Error('Custom duration must be between 5 and 3600 seconds.');
  return seconds;
}


async function loadEngine() {
  if (ffmpeg.loaded) return;

  setProgress(2, 'Loading local FFmpeg engine...');

  async function getFile(path, type) {
    console.log('Fetching:', path);

    const response = await fetch(path);

    if (!response.ok) {
      throw new Error(
        `Cannot load ${path}: HTTP ${response.status}`
      );
    }

    console.log('Loaded:', path, response.status);

    const blob = await response.blob();

    return URL.createObjectURL(
      new Blob([blob], { type })
    );
  }

  let coreURL;
  let wasmURL;

  try {
    coreURL = await getFile(
      '/ffmpeg/ffmpeg-core.js',
      'text/javascript'
    );

    wasmURL = new URL('/ffmpeg/ffmpeg-core.wasm', window.location.origin).href;

    await ffmpeg.load({
      coreURL,
      wasmURL
    });

    console.log('FFmpeg loaded successfully!');
  } finally {
    if (coreURL) URL.revokeObjectURL(coreURL);
    if (wasmURL) URL.revokeObjectURL(wasmURL);
  }
}


$('start').addEventListener('click', async () => {
  if (!selectedFile) return;
  $('start').disabled = true;
  $('error').textContent = '';
  $('results').hidden = true;
  outputs = [];
  let inputName = '/input/video';
  try {
    const clipLength = getClipLength();
    const duration = await getDuration(selectedFile);
    if (!Number.isFinite(duration) || duration <= 0) throw new Error('Could not determine video duration.');
    const count = Math.ceil(duration / clipLength);
    if (count > 300) throw new Error('This would create more than 300 clips. Choose a longer clip duration.');
    await loadEngine();
    setProgress(5, 'Reading video…');
    // Mount the file so FFmpeg reads it in pieces instead of loading it all into memory.
    await ffmpeg.createDir('/input');
    const ext = selectedFile.name.split('.').pop().toLowerCase();
    inputName = `/input/video.${ext}`;
    await ffmpeg.mount('WORKERFS', { blobs: [{ name: `video.${ext}`, data: selectedFile }] }, '/input');

    const baseName = safeName(selectedFile.name);
    const quality = $('quality').value;
    const crf = quality === 'high' ? '18' : quality === 'fast' ? '27' : '23';
    const framing = $('format').value;
    const vf = framing === 'vertical'
      ? 'scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,setsar=1'
      : framing === 'square'
      ? 'scale=1080:1080:force_original_aspect_ratio=increase,crop=1080:1080,setsar=1'
      : 'scale=trunc(iw/2)*2:trunc(ih/2)*2,setsar=1';

    for (let i = 0; i < count; i++) {
      const start = i * clipLength;
      const clipSeconds = Math.min(clipLength, duration - start);
      const out = `${baseName}_part_${String(i + 1).padStart(2, '0')}.mp4`;
      setProgress(8 + (i / count) * 86, `Creating clip ${i + 1} of ${count}…`);
      const args = ['-ss', String(start), '-i', inputName, '-t', String(clipSeconds),
        '-vf', vf, '-c:v', 'libx264', '-preset', quality === 'fast' ? 'ultrafast' : 'veryfast',
        '-crf', crf, '-pix_fmt', 'yuv420p', '-movflags', '+faststart'];
      if ($('keepAudio').checked) args.push('-c:a', 'aac', '-b:a', '128k');
      else args.push('-an');
      args.push('-avoid_negative_ts', 'make_zero', out);

      // Keep original shape: copy without re-encoding (much faster).
      if (framing === 'original') {
        args.splice(0, args.length,
          '-ss', String(start), '-i', inputName, '-t', String(clipSeconds),
          '-c:v', 'copy',
          ...($('keepAudio').checked ? ['-c:a', 'copy'] : ['-an']),
          '-avoid_negative_ts', 'make_zero', '-movflags', '+faststart', out);
      }

      const onLog = ({ message }) => {
        const m = message.match(/time=(\d+):(\d+):([\d.]+)/);
        if (!m) return;
        const done = m[1] * 3600 + m[2] * 60 + Number(m[3]);
        const part = Math.min(done / clipSeconds, 1);
        setProgress(8 + ((i + part) / count) * 86, `Creating clip ${i + 1} of ${count}…`);
      };
      ffmpeg.on('log', onLog);
      await ffmpeg.exec(args);
      ffmpeg.off('log', onLog);
      const data = await ffmpeg.readFile(out);
      outputs.push({ name: out, data: new Blob([data], { type: 'video/mp4' }), seconds: clipSeconds });
      await ffmpeg.deleteFile(out);
      setProgress(8 + ((i + 1) / count) * 86, `Created clip ${i + 1} of ${count}`);
    }
    renderResults(duration, clipLength);
    setProgress(100, 'Finished!');
  } catch (error) {
    console.error(error);
    showError(`Could not process this video: ${error?.message || error}\nMake sure the dev server is running, then check the Console (F12).`);
    setProgress(0, 'Processing stopped');
  } finally {
    try { await ffmpeg.unmount('/input'); await ffmpeg.deleteDir('/input'); } catch {}
    $('start').disabled = false;
  }
});

function renderResults(duration, clipLength) {
  $('results').hidden = false;
  $('resultSummary').textContent = `${outputs.length} clips • ${(duration / 60).toFixed(1)} minutes total • up to ${clipLength}s each`;
  const list = $('clipList');
  list.replaceChildren();
  outputs.forEach((clip, index) => {
    const row = document.createElement('div'); row.className = 'clip';
    const left = document.createElement('div');
    const name = document.createElement('div'); name.className = 'clipname'; name.textContent = `Part ${index + 1}`;
    const meta = document.createElement('div'); meta.className = 'clipmeta'; meta.textContent = `${clip.seconds.toFixed(1)} seconds • ${clip.name}`;
    left.append(name, meta);
    const button = document.createElement('button'); button.className = 'download'; button.textContent = '⬇ Download MP4';
    button.addEventListener('click', () => downloadBlob(clip.data, clip.name));
    row.append(left, button); list.append(row);
  });
  $('results').scrollIntoView({ behavior: 'smooth', block: 'start' });
}
$('zip').addEventListener('click', async () => {
  if (!outputs.length) return;
    if (window.showDirectoryPicker) {
    try {
      const folder = await window.showDirectoryPicker({ mode: 'readwrite' });
      $('zip').disabled = true;
      for (const [i, clip] of outputs.entries()) {
        $('zip').textContent = `Saving ${i + 1} of ${outputs.length}…`;
        const file = await folder.getFileHandle(clip.name, { create: true });
        const writer = await file.createWritable();
        await writer.write(clip.data);
        await writer.close();
      }
      $('error').textContent = '';
    } catch (error) {
      if (error.name !== 'AbortError') showError(`Saving failed: ${error.message}`);
    } finally {
      $('zip').disabled = false;
      $('zip').textContent = 'Download all (.ZIP)';
    }
    return;
  }
  if (outputs.reduce((total, clip) => total + clip.data.size, 0) > 1024 ** 3) {
    showError('These clips are too large to ZIP. Download them one at a time.');
    return;
  }
  $('zip').disabled = true; $('zip').textContent = 'Preparing ZIP…';
  try {
    const zip = new JSZip();
    outputs.forEach(clip => zip.file(clip.name, clip.data));
    const blob = await zip.generateAsync({ type: 'blob', compression: 'STORE' });
    downloadBlob(blob, `${safeName(selectedFile.name)}_reel_parts.zip`);
  } catch (error) {
    showError(`ZIP creation failed: ${error.message}`);
  } finally {
    $('zip').disabled = false; $('zip').textContent = 'Download all (.ZIP)';
  }
});