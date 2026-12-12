import { chromium } from 'playwright';
import fs from 'node:fs/promises';

const baseURL = process.env.BASE_URL || 'http://127.0.0.1:4173/';
const browser = await chromium.launch({headless:true,args:['--no-sandbox','--disable-dev-shm-usage']});
const page = await browser.newPage({acceptDownloads:true,viewport:{width:1440,height:1000}});
const pageErrors = [];
const consoleErrors = [];
await page.addInitScript(() => {
  const NativeRecorder = window.MediaRecorder;
  window.__mediaRecorderCreated = 0;
  if (NativeRecorder) {
    function TrackedMediaRecorder(...args) {
      window.__mediaRecorderCreated++;
      return new NativeRecorder(...args);
    }
    TrackedMediaRecorder.prototype = NativeRecorder.prototype;
    Object.setPrototypeOf(TrackedMediaRecorder, NativeRecorder);
    TrackedMediaRecorder.isTypeSupported = NativeRecorder.isTypeSupported.bind(NativeRecorder);
    window.MediaRecorder = TrackedMediaRecorder;
  }
});
page.on('pageerror', error => pageErrors.push(error.message));
page.on('console', message => { if (message.type() === 'error') consoleErrors.push(message.text()); });

try {
  const response = await page.goto(baseURL,{waitUntil:'domcontentloaded',timeout:30000});
  if (!response?.ok()) throw new Error(`Page returned HTTP ${response?.status()}`);
  try {
    await page.waitForFunction(() => Boolean(window.rtrTemplate?.ready),null,{timeout:60000});
  } catch (error) {
    throw new Error(`${error.message}; pageErrors=${pageErrors.join(' | ')}; consoleErrors=${consoleErrors.join(' | ')}`);
  }
  await page.evaluate(async () => { await window.rtrTemplate.ready; });
  if (!(await page.evaluate(() => document.fonts.check('700 29px Russia')))) {
    throw new Error('Russia font did not load');
  }

  const title = 'EXPORT_TEXT_CHECK_1337_LONG_TITLE';
  await page.locator('#title').fill(title);
  await page.waitForFunction(expected => document.querySelector('#wordmark')?.textContent === expected,title);
  await page.evaluate(() => window.rtrTemplate.renderFrame(120));
  const titleBox = await page.evaluate(() => {
    const stage = document.querySelector('#stage').getBoundingClientRect();
    const word = document.querySelector('#wordmark').getBoundingClientRect();
    const sx = stage.width / 960;
    const sy = stage.height / 540;
    return {
      x:(word.left-stage.left)/sx*2,
      y:(word.top-stage.top)/sy*2,
      width:word.width/sx*2,
      height:word.height/sy*2,
    };
  });

  await page.locator('#exportFormat').selectOption('mp4');
  await page.locator('#exportVideo').click();
  await page.waitForFunction(() => {
    const link = document.querySelector('#downloadVideo');
    return link && !link.hidden && link.href.startsWith('blob:');
  },null,{timeout:240000});

  const videoInfo = await page.evaluate(async box => {
    const link = document.querySelector('#downloadVideo');
    const blob = await fetch(link.href).then(response => response.blob());
    const video = document.createElement('video');
    video.muted = true;
    video.src = link.href;
    await new Promise((resolve,reject) => {
      video.onloadedmetadata = resolve;
      video.onerror = () => reject(new Error('Exported MP4 could not be decoded'));
      setTimeout(() => reject(new Error('Timed out loading exported MP4')),30000);
    });
    video.currentTime = Math.min(4.8,video.duration-0.1);
    await new Promise((resolve,reject) => {
      video.onseeked = resolve;
      video.onerror = () => reject(new Error('Could not seek exported MP4'));
    });
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    const context = canvas.getContext('2d',{willReadFrequently:true});
    context.drawImage(video,0,0);
    const pixels = context.getImageData(0,0,canvas.width,canvas.height).data;
    const x0 = Math.max(0,Math.floor(box.x));
    const y0 = Math.max(0,Math.floor(box.y));
    const x1 = Math.min(canvas.width,Math.ceil(box.x+box.width));
    const y1 = Math.min(canvas.height,Math.ceil(box.y+box.height));
    let brightPixels = 0;
    for(let y=y0;y<y1;y++) for(let x=x0;x<x1;x++) {
      const offset=(y*canvas.width+x)*4;
      // The title color is the editor's light text color. A strict RGB
      // threshold excludes the blue plaque and its pale lighting streaks.
      if(pixels[offset]>215 && pixels[offset+1]>225 && pixels[offset+2]>235 && pixels[offset+3]>200) brightPixels++;
    }
    return {
      size:blob.size,type:blob.type,duration:video.duration,
      width:video.videoWidth,height:video.videoHeight,brightPixels,
    };
  },titleBox);

  if (videoInfo.size < 50000) throw new Error(`MP4 unexpectedly small: ${videoInfo.size} bytes`);
  if (!videoInfo.type.includes('mp4')) throw new Error(`Unexpected export MIME type: ${videoInfo.type}`);
  if (videoInfo.width !== 1920 || videoInfo.height !== 1080) {
    throw new Error(`Unexpected video dimensions: ${videoInfo.width}x${videoInfo.height}`);
  }
  if (videoInfo.duration < 4.8 || videoInfo.duration > 5.3) {
    throw new Error(`Unexpected video duration: ${videoInfo.duration}`);
  }
  if (videoInfo.brightPixels < 40) {
    throw new Error(`Custom title was not detected in the exported video (bright pixels: ${videoInfo.brightPixels})`);
  }

  const [download] = await Promise.all([
    page.waitForEvent('download',{timeout:30000}),
    page.locator('#downloadVideo').click(),
  ]);
  const downloadedPath = await download.path();
  const stat = await fs.stat(downloadedPath);
  if (stat.size < 50000) throw new Error('Downloaded MP4 is empty or incomplete');
  const mp4Encoder = await page.evaluate(() => window.__lastExportEncoder);
  if (pageErrors.length || consoleErrors.length) throw new Error(`Browser errors: ${[...pageErrors,...consoleErrors].join(' | ')}`);

  const oldUrl = await page.locator('#downloadVideo').getAttribute('href');
  await page.locator('#exportFormat').selectOption('webm');
  await page.locator('#exportVideo').click();
  await page.waitForFunction(previous => {
    const link = document.querySelector('#downloadVideo');
    return link && !link.hidden && link.href.startsWith('blob:') && link.getAttribute('href') !== previous;
  },oldUrl,{timeout:240000});

  const webmInfo = await page.evaluate(async () => {
    const blob = await fetch(document.querySelector('#downloadVideo').href).then(response => response.blob());
    const video = document.createElement('video');
    video.muted = true;
    video.src = URL.createObjectURL(blob);
    await new Promise((resolve,reject) => {
      video.onloadedmetadata = resolve;
      video.onerror = () => reject(new Error('Exported WebM could not be decoded'));
      setTimeout(() => reject(new Error('Timed out loading exported WebM')),30000);
    });
    return {type:blob.type,size:blob.size,duration:video.duration,width:video.videoWidth,height:video.videoHeight};
  });
  const webmEncoder = await page.evaluate(() => window.__lastExportEncoder);
  const mediaRecorderInstances = await page.evaluate(() => window.__mediaRecorderCreated);
  const mediaRecorderStatus = await page.evaluate(() => window.__mediaRecorderStatus);
  if (!['MediaRecorder','WebCodecs'].includes(webmEncoder)) throw new Error(`Unexpected WebM encoder: ${webmEncoder}`);
  if (webmEncoder === 'MediaRecorder' && mediaRecorderStatus !== 'recorded') {
    throw new Error(`MediaRecorder output status is ${mediaRecorderStatus}`);
  }
  if (!['recorded','skipped-slow-render','unsupported','preflight'].includes(mediaRecorderStatus)) {
    throw new Error(`Unexpected MediaRecorder status: ${mediaRecorderStatus}`);
  }
  if (!webmInfo.type.includes('webm') || webmInfo.size < 50000) throw new Error('WebM output is invalid');
  if (webmInfo.width !== 1920 || webmInfo.height !== 1080) throw new Error(`Unexpected WebM dimensions: ${webmInfo.width}x${webmInfo.height}`);
  if (webmInfo.duration < 4.8 || webmInfo.duration > 5.4) throw new Error(`Unexpected WebM duration: ${webmInfo.duration}`);
  if (pageErrors.length || consoleErrors.length) throw new Error(`Browser errors: ${[...pageErrors,...consoleErrors].join(' | ')}`);

  console.log(JSON.stringify({
    result:'PASS',page:'loaded',font:'loaded',customTitleInMp4:true,
    mp4:{encoder:mp4Encoder,type:videoInfo.type,size:videoInfo.size,duration:videoInfo.duration,dimensions:`${videoInfo.width}x${videoInfo.height}`,brightTitlePixels:videoInfo.brightPixels},
    mp4Download:{filename:download.suggestedFilename(),size:stat.size},
    webm:{encoder:webmEncoder,type:webmInfo.type,size:webmInfo.size,duration:webmInfo.duration,dimensions:`${webmInfo.width}x${webmInfo.height}`},
    mediaRecorderInstances,mediaRecorderStatus,
  },null,2));
} finally {
  await browser.close();
}
