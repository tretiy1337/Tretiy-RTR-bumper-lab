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
  return stylesheet.replace('Russia-Bold.ttf', fontUrl);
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
  const surfaces = [...stage.querySelectorAll('canvas')];
  const serializer = new XMLSerializer();
  const viewWidth = width / 2;
  const viewHeight = height / 2;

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
    const style = document.createElement('style');
    style.textContent = stylesheet;
    snapshot.prepend(style);
    // The XHTML namespace is explicit so Safari/Chromium both render HTML
    // text (including the user-edited wordmark) inside SVG foreignObject.
    snapshot.setAttribute('xmlns', 'http://www.w3.org/1999/xhtml');
    const drawingMarkup = serializer.serializeToString(snapshot);
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${viewWidth} ${viewHeight}" preserveAspectRatio="none"><foreignObject x="0" y="0" width="${viewWidth}" height="${viewHeight}">${drawingMarkup}</foreignObject></svg>`;
    const image = new Image();
    image.decoding = 'async';
    image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
    await image.decode();
    drawing.clearRect(0, 0, width, height);
    drawing.drawImage(image, 0, 0, width, height);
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

export async function exportVideo(settings, {format, signal, onProgress, onFallback, onRetry}) {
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
  const webm = format === 'webm';

  try {
    const [renderer, audio] = await Promise.all([
      prepareRenderer(iframe, settings, signal),
      fetchAsset(webm ? 'soundtrack.opus' : 'soundtrack.m4a', signal).then(response => response.arrayBuffer()),
    ]);
    // Wait until the iframe is loaded before reading its embedded stylesheet.
    const stylesheet = await captureStyle(iframe.contentDocument, signal);
    signal.throwIfAborted();
    audioInput = new Input({formats: [webm ? OGG : MP4], source: new BufferSource(audio)});
    const soundtrack = await audioInput.getPrimaryAudioTrack();
    if (!soundtrack || await soundtrack.getCodec() !== (webm ? 'opus' : 'aac')) throw new ExportError('exportAudio');

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const captureFrame = createFrameCapture(iframe.contentDocument.getElementById('stage'), stylesheet, canvas);
    const renderFrames = async (writeFrame) => {
      for (let frame = 0; frame < frameCount; frame++) {
        signal.throwIfAborted();
        try {
          renderer.renderFrame(frame);
          await captureFrame();
        } catch (cause) {
          console.error('Video frame capture', frame + 1, cause);
          throw new ExportError('exportFrameFailed', frame + 1);
        }
        await writeFrame(frame);
        onProgress(frame + 1);
        if (frame % 4 === 0) await new Promise(resolve => setTimeout(resolve, 0));
      }
    };

    if (webm) return await encodeWebm(canvas, renderFrames, soundtrack, signal, onRetry);

    try {
      if (globalThis.VideoEncoder && await canEncodeVideo('avc', {width, height, frameRate: fps, bitrate})) {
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
      return await encodeInSoftware(canvas, renderFrames, soundtrack, signal);
    } catch (error) {
      signal.throwIfAborted();
      if (error.interfaceMessage) throw error;
      console.error('Software H.264 export', error);
      throw new ExportError('exportCodec');
    }
  } finally {
    audioInput?.dispose();
    iframe.remove();
  }
}
