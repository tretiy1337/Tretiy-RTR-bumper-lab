import {
  BufferSource, BufferTarget, CanvasSource, EncodedAudioPacketSource,
  EncodedPacketSink, EncodedVideoPacketSource, Input, MP4, Mp4OutputFormat, OGG, Output, WebMOutputFormat, canEncodeVideo,
} from 'https://cdn.jsdelivr.net/npm/mediabunny@1.64.0/dist/bundles/mediabunny.min.mjs';

const width = 1920;
const height = 1080;
const fps = 25;
const frameCount = 125;
const duration = frameCount / fps;
const bitrate = 16_000_000;
const buildQuery = new URL(import.meta.url).search;

// Older editors import this exporter without loading the translation script.
class ExportError extends Error {
  constructor(key, value) {
    super('Не удалось создать видео.');
    this.interfaceMessage = {key, value};
  }
}

async function fetchAsset(path, signal) {
  const url = new URL(path, import.meta.url);
  url.search = buildQuery;
  const response = await fetch(url, {signal});
  if (!response.ok) throw new ExportError('exportAssets');
  return response;
}

async function captureStyle(sourceDocument, signal) {
  // The GitHub Pages build embeds CSS in index.html, so there is no style.css
  // to fetch. Read the actual stylesheet from the loaded export iframe.
  const stylesheet = sourceDocument.querySelector('style')?.textContent;
  if (!stylesheet) throw new ExportError('exportAssets');
  const font = await fetchAsset('Russia-Bold.ttf', signal).then(response => response.blob());
  const fontUrl = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(font);
  });

  // SVG foreignObject text is inconsistently rasterized by browsers. Load the
  // same font into the exporting document so the wordmark can be painted
  // directly onto the video canvas instead of depending on foreignObject text.
  const fontFace = new FontFace('Russia', `url("${fontUrl}")`, {weight: '700', style: 'normal'});
  await fontFace.load();
  document.fonts.add(fontFace);
  return {stylesheet: stylesheet.replace('Russia-Bold.ttf', fontUrl), fontFace};
}

async function prepareRenderer(iframe, settings, signal) {
  const loaded = new Promise((resolve, reject) => {
    iframe.addEventListener('load', resolve, {once: true, signal});
    signal.addEventListener('abort', () => reject(signal.reason), {once: true});
  });
  document.body.append(iframe);
  await loaded;
  signal.throwIfAborted();
  const renderer = iframe.contentWindow.rtrTemplate;
  if (!renderer) throw new ExportError('exportSceneFailed');
  await renderer.ready;
  await renderer.setSettings(settings);
  return renderer;
}

function createFrameCapture(stage, stylesheet, canvas) {
  const drawing = canvas.getContext('2d', {alpha: false});
  const sourceDocument = stage.ownerDocument;
  const sourceWindow = sourceDocument.defaultView;
  const surfaces = [...stage.querySelectorAll('canvas')];
  const wordmark = sourceDocument.getElementById('wordmark');
  const plaqueCrop = sourceDocument.getElementById('plaqueCrop');
  const plaque = wordmark?.parentElement;
  const serializer = new XMLSerializer();
  const viewWidth = width / 2;
  const viewHeight = height / 2;

  function paintWordmark() {
    if (!wordmark || !plaqueCrop || plaqueCrop.hidden) return;
    const style = sourceWindow.getComputedStyle(wordmark);
    const text = wordmark.textContent || '';
    if (!text || style.visibility === 'hidden' || style.display === 'none') return;

    const stageRect = stage.getBoundingClientRect();
    const textRect = wordmark.getBoundingClientRect();
    const stageScaleX = stageRect.width / viewWidth;
    const stageScaleY = stageRect.height / viewHeight;
    // DOMRect includes the iframe's 2× export layout scale. Remove that
    // scale before applying the wordmark's own CSS transform to the canvas.
    const textScaleX = textRect.width / Math.max(1, wordmark.offsetWidth * stageScaleX);
    const textScaleY = textRect.height / Math.max(1, wordmark.offsetHeight * stageScaleY);
    const x = (textRect.left - stageRect.left) / stageScaleX;
    const top = (textRect.top - stageRect.top) / stageScaleY;

    const cropRect = plaqueCrop.getBoundingClientRect();
    const plaqueRect = plaque?.getBoundingClientRect();
    const clipLeft = Math.max(
      (cropRect.left - stageRect.left) / stageScaleX,
      plaqueRect ? (plaqueRect.left - stageRect.left) / stageScaleX : 0,
    );
    const clipTop = Math.max(
      (cropRect.top - stageRect.top) / stageScaleY,
      plaqueRect ? (plaqueRect.top - stageRect.top) / stageScaleY : 0,
    );
    const clipRight = Math.min(
      (cropRect.right - stageRect.left) / stageScaleX,
      plaqueRect ? (plaqueRect.right - stageRect.left) / stageScaleX : viewWidth,
    );
    const clipBottom = Math.min(
      (cropRect.bottom - stageRect.top) / stageScaleY,
      plaqueRect ? (plaqueRect.bottom - stageRect.top) / stageScaleY : viewHeight,
    );

    drawing.save();
    drawing.setTransform(2, 0, 0, 2, 0, 0);
    drawing.beginPath();
    drawing.rect(clipLeft, clipTop, Math.max(0, clipRight - clipLeft), Math.max(0, clipBottom - clipTop));
    drawing.clip();

    drawing.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
    drawing.textBaseline = 'alphabetic';
    drawing.fillStyle = style.color;
    drawing.shadowColor = 'rgba(200, 241, 255, 0.35)';
    drawing.shadowBlur = 1.3;
    drawing.shadowOffsetY = 0.6;
    if ('letterSpacing' in drawing) drawing.letterSpacing = style.letterSpacing;

    const metrics = drawing.measureText('Hg');
    const ascent = metrics.fontBoundingBoxAscent || metrics.actualBoundingBoxAscent || parseFloat(style.fontSize) * 0.8;
    drawing.translate(x, top + ascent * textScaleY);
    drawing.scale(textScaleX, textScaleY);
    drawing.fillText(text, 0, 0);
    drawing.restore();
  }

  return async () => {
    // Snapshot the same DOM/SVG layers as the preview, including its canvases.
    const snapshot = stage.cloneNode(true);
    // Freeze the scene in its native 960×540 coordinates. Do not copy the
    // responsive preview transform into the export frame.
    Object.assign(snapshot.style, {
      transform: 'none', position: 'relative', left: '0', top: '0',
      width: `${viewWidth}px`, height: `${viewHeight}px`, margin: '0',
    });
    snapshot.querySelectorAll('canvas').forEach((element, index) => {
      const bitmap = document.createElement('img');
      for (const {name, value} of element.attributes) bitmap.setAttribute(name, value);
      bitmap.src = surfaces[index].toDataURL('image/png');
      element.replaceWith(bitmap);
    });
    // Render the editable wordmark separately on the export canvas. Some
    // browser SVG foreignObject implementations omit HTML text even when the
    // surrounding scene is captured correctly.
    snapshot.querySelector('#wordmark')?.style.setProperty('visibility', 'hidden', 'important');
    const style = document.createElement('style');
    style.textContent = stylesheet;
    snapshot.prepend(style);
    // The XHTML namespace is explicit so Safari/Chromium both render HTML
    // layers inside SVG foreignObject.
    snapshot.setAttribute('xmlns', 'http://www.w3.org/1999/xhtml');
    const drawingMarkup = serializer.serializeToString(snapshot);
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${viewWidth} ${viewHeight}" preserveAspectRatio="none"><foreignObject x="0" y="0" width="${viewWidth}" height="${viewHeight}">${drawingMarkup}</foreignObject></svg>`;
    const image = new Image();
    image.decoding = 'async';
    image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
    await image.decode();
    drawing.clearRect(0, 0, width, height);
    drawing.drawImage(image, 0, 0, width, height);
    paintWordmark();
  };
}

async function copyPackets(track, source, signal, trimPrimingFromDuration = false) {
  const decoderConfig = await track.getDecoderConfig();
  let timestampOffset;
  for await (const packet of new EncodedPacketSink(track).packets()) {
    signal.throwIfAborted();
    if (packet.timestamp >= duration) break;
    timestampOffset ??= trimPrimingFromDuration ? Math.max(0, -packet.timestamp) : 0;
    // WebM writes priming as a track delay but counts it in the segment duration.
    const remaining = duration - packet.timestamp - timestampOffset;
    const sample = trimPrimingFromDuration && remaining < packet.duration
      ? packet.clone({duration: Math.max(0, remaining)}) : packet;
    await source.add(sample, {decoderConfig});
  }
  source.close();
}

async function writeVideoFile(format, video, soundtrack, audioCodec, writeVideo, signal) {
  const target = new BufferTarget();
  const output = new Output({format, target});
  const sound = new EncodedAudioPacketSource(audioCodec);
  output.addVideoTrack(video, {frameRate: fps});
  output.addAudioTrack(sound);

  try {
    await output.start();
    await copyPackets(soundtrack, sound, signal, audioCodec === 'opus');
    await writeVideo();
    signal.throwIfAborted();
    video.close();
    await output.finalize();
    signal.throwIfAborted();
    return new Blob([target.buffer], {type: format.mimeType});
  } catch (error) {
    if (output.state === 'started' || output.state === 'pending') {
      await output.cancel().catch(cleanupError => console.warn('Video export cleanup', cleanupError));
    }
    throw error;
  }
}

async function loadSoftwareEncoder(signal) {
  if (!globalThis.HME) {
    const script = document.createElement('script');
    script.src = new URL('https://cdn.jsdelivr.net/npm/h264-mp4-encoder@1.0.12/embuild/dist/h264-mp4-encoder.web.js');
    try {
      await new Promise((resolve, reject) => {
        script.addEventListener('load', resolve, {once: true, signal});
        script.addEventListener('error', () => reject(new ExportError('exportAssets')), {once: true, signal});
        signal.addEventListener('abort', () => reject(signal.reason), {once: true});
        document.head.append(script);
      });
    } finally {
      script.remove();
    }
  }
  signal.throwIfAborted();
  return globalThis.HME.createH264MP4Encoder();
}

async function encodeInSoftware(canvas, renderFrames, soundtrack, signal) {
  const encoder = await loadSoftwareEncoder(signal);
  let encodedVideo;
  try {
    signal.throwIfAborted();
    Object.assign(encoder, {width, height, frameRate: fps, kbps: bitrate / 1000, speed: 5, groupOfPictures: fps});
    encoder.initialize();
    const drawing = canvas.getContext('2d');
    await renderFrames(() => encoder.addFrameRgba(drawing.getImageData(0, 0, width, height).data));
    encoder.finalize();
    encodedVideo = encoder.FS.readFile(encoder.outputFilename);
  } finally {
    encoder.delete();
  }

  const input = new Input({formats: [MP4], source: new BufferSource(encodedVideo)});
  try {
    const track = await input.getPrimaryVideoTrack();
    if (!track || await track.getCodec() !== 'avc') throw new ExportError('exportCodec');
    const video = new EncodedVideoPacketSource('avc');
    return await writeVideoFile(new Mp4OutputFormat({fastStart: 'in-memory'}), video, soundtrack, 'aac',
      () => copyPackets(track, video, signal), signal);
  } finally {
    input.dispose();
  }
}

async function encodeWebm(canvas, renderFrames, soundtrack, signal, onRetry) {
  const config = {width, height, frameRate: fps, bitrate: 10_000_000};
  for (const codec of ['vp9', 'vp8']) {
    signal.throwIfAborted();
    if (!await canEncodeVideo(codec, config)) continue;
    try {
      const video = new CanvasSource(canvas, {codec, bitrate: config.bitrate, keyFrameInterval: 1});
      return await writeVideoFile(new WebMOutputFormat(), video, soundtrack, 'opus',
        () => renderFrames(frame => video.add(frame / fps, 1 / fps, {keyFrame: frame % fps === 0})), signal);
    } catch (error) {
      signal.throwIfAborted();
      if (error.interfaceMessage) throw error;
      console.warn(`${codec} WebM encoding failed`, error);
      onRetry?.();
    }
  }
  throw new ExportError('exportWebmCodec');
}

function waitForFrame(signal, delay) {
  if (delay <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timeout);
      reject(signal.reason);
    };
    const timeout = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, delay);
    signal.addEventListener('abort', onAbort, {once: true});
  });
}

function mediaRecorderType(format) {
  if (!globalThis.MediaRecorder?.isTypeSupported) return null;
  const candidates = format === 'webm'
    ? ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm']
    : ['video/mp4;codecs=avc1.42E01E,mp4a.40.2', 'video/mp4;codecs=avc1.4D002A,mp4a.40.2', 'video/mp4'];
  return candidates.find(type => MediaRecorder.isTypeSupported(type)) || null;
}

async function encodeWithMediaRecorder(canvas, renderFrames, soundtrackBytes, format, signal, onRecording) {
  globalThis.__mediaRecorderStatus = 'unsupported';
  const mimeType = mediaRecorderType(format);
  const AudioContextClass = globalThis.AudioContext || globalThis.webkitAudioContext;
  if (!mimeType || !AudioContextClass || !canvas.captureStream) return null;
  globalThis.__mediaRecorderStatus = 'preflight';

  // Probe a few frames before opening a real-time recording. DOM-to-canvas
  // rasterization can be slower than the target frame interval on mobile;
  // skip MediaRecorder early in that case instead of making users wait for
  // a long, unusable take before falling back to timestamp-based encoding.
  const probeFrames = Math.min(6, frameCount);
  const probeStartedAt = performance.now();
  await renderFrames(async () => {}, probeFrames, false);
  signal.throwIfAborted();
  const averageFrameTime = (performance.now() - probeStartedAt) / probeFrames;
  if (averageFrameTime > (1000 / fps) * 0.9) {
    globalThis.__lastExportEncoder = 'WebCodecs';
    globalThis.__mediaRecorderStatus = 'skipped-slow-render';
    return null;
  }

  let audioContext;
  let recorder;
  let stream;
  let source;
  const chunks = [];
  try {
    audioContext = new AudioContextClass();
    await audioContext.resume();
    signal.throwIfAborted();

    const audioBuffer = await audioContext.decodeAudioData(soundtrackBytes.slice(0));
    const audioDestination = audioContext.createMediaStreamDestination();
    source = audioContext.createBufferSource();
    source.buffer = audioBuffer;
    source.connect(audioDestination);

    const canvasStream = canvas.captureStream(fps);
    stream = new MediaStream([
      ...canvasStream.getVideoTracks(),
      ...audioDestination.stream.getAudioTracks(),
    ]);
    recorder = new MediaRecorder(stream, {
      mimeType,
      videoBitsPerSecond: bitrate,
      audioBitsPerSecond: 192_000,
    });
    recorder.addEventListener('dataavailable', event => {
      if (event.data?.size) chunks.push(event.data);
    });
    const stopped = new Promise((resolve, reject) => {
      recorder.addEventListener('stop', resolve, {once: true});
      recorder.addEventListener('error', event => reject(event.error || new Error('MediaRecorder failed')), {once: true});
    });

    onRecording?.();
    recorder.start(250);
    source.start();
    const recordingStartedAt = performance.now();
    await renderFrames(async frame => {
      signal.throwIfAborted();
      const frameDeadline = recordingStartedAt + ((frame + 1) * 1000 / fps);
      await waitForFrame(signal, frameDeadline - performance.now());
    });
    signal.throwIfAborted();
    const elapsed = performance.now() - recordingStartedAt;
    recorder.stop();
    await stopped;
    // MediaRecorder timestamps frames in real time. If DOM rasterization
    // cannot keep up with the requested frame rate, discard this take and
    // use the timestamp-based encoder so the exported bumper stays 5 seconds.
    if (elapsed > duration * 1000 * 1.1) {
      throw new Error('MediaRecorder could not maintain the target frame rate');
    }

    const blob = new Blob(chunks, {type: recorder.mimeType || mimeType});
    if (!blob.size) throw new ExportError(format === 'webm' ? 'exportWebmCodec' : 'exportCodec');
    globalThis.__lastExportEncoder = 'MediaRecorder';
    globalThis.__mediaRecorderStatus = 'recorded';
    return blob;
  } finally {
    if (recorder && recorder.state !== 'inactive') {
      try { recorder.stop(); } catch {}
    }
    source?.stop();
    stream?.getTracks().forEach(track => track.stop());
    audioContext?.close().catch(() => {});
  }
}

export async function exportVideo(settings, {format, signal, onProgress, onFallback, onRetry, onRecording}) {
  signal.throwIfAborted();

  const iframe = document.createElement('iframe');
  const iframeUrl = new URL('index.html', import.meta.url);
  iframeUrl.search = buildQuery;
  iframeUrl.searchParams.set('export', '');
  iframe.src = iframeUrl.href;
  iframe.className = 'export-frame';
  iframe.title = 'Export scene';
  iframe.setAttribute('aria-hidden', 'true');
  iframe.tabIndex = -1;
  let audioInput;
  let exportFont;
  const webm = format === 'webm';

  try {
    const [renderer, audio] = await Promise.all([
      prepareRenderer(iframe, settings, signal),
      fetchAsset(webm ? 'soundtrack.opus' : 'soundtrack.m4a', signal).then(response => response.arrayBuffer()),
    ]);
    // Wait until the iframe is loaded before reading its embedded stylesheet.
    const capturedStyle = await captureStyle(iframe.contentDocument, signal);
    const stylesheet = capturedStyle.stylesheet;
    exportFont = capturedStyle.fontFace;
    signal.throwIfAborted();
    audioInput = new Input({formats: [webm ? OGG : MP4], source: new BufferSource(audio)});
    const soundtrack = await audioInput.getPrimaryAudioTrack();
    if (!soundtrack || await soundtrack.getCodec() !== (webm ? 'opus' : 'aac')) throw new ExportError('exportAudio');

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const captureFrame = createFrameCapture(iframe.contentDocument.getElementById('stage'), stylesheet, canvas);
    const renderFrames = async (writeFrame, limit = frameCount, reportProgress = true) => {
      for (let frame = 0; frame < Math.min(frameCount, limit); frame++) {
        signal.throwIfAborted();
        try {
          renderer.renderFrame(frame);
          await captureFrame();
        } catch (cause) {
          console.error('Video frame capture', frame + 1, cause);
          throw new ExportError('exportFrameFailed', frame + 1);
        }
        await writeFrame(frame);
        if (reportProgress) onProgress(frame + 1);
        if (frame % 4 === 0) await new Promise(resolve => setTimeout(resolve, 0));
      }
    };

    try {
      const recorded = await encodeWithMediaRecorder(canvas, renderFrames, audio, format, signal, onRecording);
      if (recorded) return recorded;
    } catch (error) {
      signal.throwIfAborted();
      if (error.interfaceMessage) throw error;
      console.warn('MediaRecorder export failed; switching to frame encoder', error);
      onRetry?.();
    }

    if (webm) {
      globalThis.__lastExportEncoder = 'WebCodecs';
      return await encodeWebm(canvas, renderFrames, soundtrack, signal, onRetry);
    }

    try {
      if (globalThis.VideoEncoder && await canEncodeVideo('avc', {width, height, frameRate: fps, bitrate})) {
        globalThis.__lastExportEncoder = 'WebCodecs';
        const video = new CanvasSource(canvas, {codec: 'avc', bitrate, keyFrameInterval: 1});
        return await writeVideoFile(new Mp4OutputFormat({fastStart: 'in-memory'}), video, soundtrack, 'aac', () => renderFrames(
          frame => video.add(frame / fps, 1 / fps, {keyFrame: frame % fps === 0}),
        ), signal);
      }
    } catch (error) {
      signal.throwIfAborted();
      if (error.interfaceMessage) throw error;
      console.warn('Browser H.264 encoder failed; switching to software encoding', error);
    }
    signal.throwIfAborted();
    onFallback?.();
    try {
      globalThis.__lastExportEncoder = 'Software H.264';
      return await encodeInSoftware(canvas, renderFrames, soundtrack, signal);
    } catch (error) {
      signal.throwIfAborted();
      if (error.interfaceMessage) throw error;
      console.error('Software H.264 export', error);
      throw new ExportError('exportCodec');
    }
  } finally {
    audioInput?.dispose();
    if (exportFont) document.fonts.delete(exportFont);
    iframe.remove();
  }
}
