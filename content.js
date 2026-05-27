// B站视频下载器 - Content Script
(function() {
  'use strict';

  if (window.__biliDownloaderLoaded) return;
  window.__biliDownloaderLoaded = true;

  const DOWNLOAD_BTN_CLASS = 'bili-download-btn';
  const PANEL_CLASS = 'bili-download-panel';
  const OVERLAY_CLASS = 'bili-download-overlay';

  // ========== 动态加载 mp4-muxer ==========
  let Mp4Muxer = null;

  async function loadMp4Muxer() {
    if (Mp4Muxer) return true;
    try {
      const script = document.createElement('script');
      script.src = 'https://unpkg.com/mp4-muxer@5.1.3/build/mp4-muxer.iife.js';
      document.head.appendChild(script);

      await new Promise((resolve, reject) => {
        script.onload = resolve;
        script.onerror = () => reject(new Error('无法加载 mp4-muxer'));
      });

      Mp4Muxer = window.Mp4Muxer;
      return !!Mp4Muxer;
    } catch (error) {
      console.error('[B站下载器] mp4-muxer 加载失败:', error);
      return false;
    }
  }

  // ========== 工具函数 ==========

  async function fetchWithProgress(url, onProgress) {
    const response = await fetch(url, {
      headers: { 'Referer': 'https://www.bilibili.com' }
    });
    if (!response.ok) throw new Error(`下载失败: HTTP ${response.status}`);

    const contentLength = response.headers.get('content-length');
    const total = contentLength ? parseInt(contentLength, 10) : 0;

    if (!onProgress || !total) {
      return await response.arrayBuffer();
    }

    const reader = response.body.getReader();
    const chunks = [];
    let received = 0;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      received += value.length;
      onProgress(Math.round((received / total) * 100));
    }

    const allChunks = new Uint8Array(received);
    let position = 0;
    for (const chunk of chunks) {
      allChunks.set(chunk, position);
      position += chunk.length;
    }
    return allChunks.buffer;
  }

  function triggerDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    }, 100);
  }

  // ========== fMP4 解析 ==========

  // 读取 box
  function readBox(view, start) {
    if (start + 8 > view.byteLength) return null;

    let size = view.getUint32(start);
    const type = String.fromCharCode(
      view.getUint8(start + 4),
      view.getUint8(start + 5),
      view.getUint8(start + 6),
      view.getUint8(start + 7)
    );

    let headerSize = 8;
    if (size === 1) {
      size = Number(view.getBigUint64(start + 8));
      headerSize = 16;
    }

    if (size < headerSize || start + size > view.byteLength) return null;

    return { type, size, headerSize, start, end: start + size };
  }

  // 查找 box
  function findBox(view, start, end, targetType) {
    let offset = start;
    while (offset < end) {
      const box = readBox(view, offset);
      if (!box) break;
      if (box.type === targetType) return box;
      offset = box.end;
    }
    return null;
  }

  // 递归查找 box
  function findBoxRecursive(buffer, targetType) {
    const view = new DataView(buffer);
    let offset = 0;

    while (offset < view.byteLength) {
      const box = readBox(view, offset);
      if (!box) break;

      if (box.type === targetType) {
        return buffer.slice(box.start, box.end);
      }

      // 容器 box，递归查找
      if (['moov', 'trak', 'mdia', 'minf', 'stbl'].includes(box.type)) {
        const result = findBoxRecursive(
          buffer.slice(box.start + box.headerSize, box.end),
          targetType
        );
        if (result) return result;
      }

      offset = box.end;
    }
    return null;
  }

  // 从 fMP4 提取 codec 信息
  function getCodecs(buffer) {
    const view = new DataView(buffer);
    let videoCodec = null;
    let audioCodec = null;

    // 查找 avc1/avc3 (视频)
    for (const codec of ['avc1', 'avc3', 'hev1', 'hvc1', 'vp09', 'av01']) {
      const box = findBoxRecursive(buffer, codec);
      if (box) {
        // 提取 profile/level
        const boxView = new DataView(box);
        if (box.byteLength > 8) {
          videoCodec = codec;
        }
        break;
      }
    }

    // 查找 mp4a (音频)
    const mp4aBox = findBoxRecursive(buffer, 'mp4a');
    if (mp4aBox) {
      audioCodec = 'mp4a.40.2';
    }

    return { videoCodec, audioCodec };
  }

  // ========== MP4 合并 ==========

  async function mergeFmp4ToMp4(videoBuffer, audioBuffer) {
    await loadMp4Muxer();

    if (!Mp4Muxer) {
      throw new Error('无法加载 MP4 处理库');
    }

    // 从 fMP4 中解析出原始样本数据
    const videoSamples = extractSamples(videoBuffer, 'video');
    const audioSamples = extractSamples(audioBuffer, 'audio');

    if (videoSamples.length === 0) {
      throw new Error('无法解析视频数据');
    }
    if (audioSamples.length === 0) {
      throw new Error('无法解析音频数据');
    }

    // 获取编码信息
    const videoCodec = videoSamples[0].codec || 'avc1.64001f';
    const audioCodec = audioSamples[0].codec || 'mp4a.40.2';

    // 使用 mp4-muxer 创建新的 MP4
    let muxerOptions = {
      target: 'buffer',
      video: {
        codec: videoCodec.startsWith('avc') ? 'avc' : videoCodec,
        width: videoSamples[0].width || 1920,
        height: videoSamples[0].height || 1080
      },
      audio: {
        codec: audioCodec.startsWith('mp4a') ? 'aac' : audioCodec,
        sampleRate: audioSamples[0].sampleRate || 44100,
        channelCount: audioSamples[0].channels || 2
      },
      fastStart: 'in-memory'
    };

    const muxer = new Mp4Muxer.Muxer(muxerOptions);

    // 添加视频样本
    for (const sample of videoSamples) {
      muxer.addVideoChunk(
        new EncodedVideoChunk({
          type: sample.keyframe ? 'key' : 'delta',
          timestamp: sample.timestamp,
          duration: sample.duration,
          data: sample.data
        })
      );
    }

    // 添加音频样本
    for (const sample of audioSamples) {
      muxer.addAudioChunk(
        new EncodedAudioChunk({
          type: 'key',
          timestamp: sample.timestamp,
          duration: sample.duration,
          data: sample.data
        })
      );
    }

    const buffer = muxer.finalize();
    return new Blob([buffer], { type: 'video/mp4' });
  }

  // 从 fMP4 提取样本
  function extractSamples(buffer, type) {
    const view = new DataView(buffer);
    const samples = [];
    let offset = 0;

    // 查找所有 moof box
    while (offset < view.byteLength) {
      const box = readBox(view, offset);
      if (!box) break;

      if (box.type === 'moof') {
        // 解析 moof 中的 traf
        const moofData = buffer.slice(box.start + box.headerSize, box.end);
        const mdatBox = findNextBox(view, box.end);

        if (mdatBox && mdatBox.type === 'mdat') {
          const mdatData = buffer.slice(mdatBox.start + mdatBox.headerSize, mdatBox.end);
          const trafSamples = parseTraf(moofData, mdatData, type);
          samples.push(...trafSamples);
          offset = mdatBox.end;
          continue;
        }
      }
      offset = box.end;
    }

    return samples;
  }

  function findNextBox(view, offset) {
    return readBox(view, offset);
  }

  function parseTraf(moofData, mdatData, type) {
    const view = new DataView(moofData);
    const samples = [];

    // 查找 traf box
    let offset = 0;
    while (offset < view.byteLength) {
      const box = readBox(view, offset);
      if (!box) break;

      if (box.type === 'traf') {
        const trafData = moofData.slice(box.start + box.headerSize, box.end);
        const trafSamples = parseTrafBox(trafData, mdatData);
        samples.push(...trafSamples);
      }
      offset = box.end;
    }

    return samples;
  }

  function parseTrafBox(trafData, mdatData) {
    const view = new DataView(trafData);
    const samples = [];
    let offset = 0;
    let baseDataOffset = 0;
    let defaultSampleDuration = 0;
    let defaultSampleSize = 0;
    let defaultSampleFlags = 0;
    let dataOffset = 0;
    let sampleCount = 0;
    let sampleDurations = [];
    let sampleSizes = [];
    let sampleFlags = [];
    let sampleOffsets = [];

    while (offset < view.byteLength) {
      const box = readBox(view, offset);
      if (!box) break;

      if (box.type === 'tfhd') {
        // 解析 tfhd
        const flags = view.getUint32(box.start + box.headerSize) & 0xFFFFFF;
        let pos = box.start + box.headerSize + 4;

        if (flags & 0x000001) { // base-data-offset-present
          baseDataOffset = Number(view.getBigUint64(pos));
          pos += 8;
        }
        if (flags & 0x000002) { // sample-description-index-present
          pos += 4;
        }
        if (flags & 0x000008) { // default-sample-duration-present
          defaultSampleDuration = view.getUint32(pos);
          pos += 4;
        }
        if (flags & 0x000010) { // default-sample-size-present
          defaultSampleSize = view.getUint32(pos);
          pos += 4;
        }
        if (flags & 0x000020) { // default-sample-flags-present
          defaultSampleFlags = view.getUint32(pos);
        }
      }

      if (box.type === 'trun') {
        // 解析 trun
        const flags = view.getUint32(box.start + box.headerSize) & 0xFFFFFF;
        let pos = box.start + box.headerSize + 4;

        sampleCount = view.getUint32(pos);
        pos += 4;

        if (flags & 0x000001) { // data-offset-present
          dataOffset = view.getInt32(pos);
          pos += 4;
        }
        if (flags & 0x000004) { // first-sample-flags-present
          pos += 4;
        }

        for (let i = 0; i < sampleCount; i++) {
          if (flags & 0x000100) { // sample-duration-present
            sampleDurations.push(view.getUint32(pos));
            pos += 4;
          } else {
            sampleDurations.push(defaultSampleDuration);
          }

          if (flags & 0x000200) { // sample-size-present
            sampleSizes.push(view.getUint32(pos));
            pos += 4;
          } else {
            sampleSizes.push(defaultSampleSize);
          }

          if (flags & 0x000400) { // sample-flags-present
            sampleFlags.push(view.getUint32(pos));
            pos += 4;
          } else {
            sampleFlags.push(defaultSampleFlags);
          }

          if (flags & 0x000800) { // sample-composition-time-offsets-present
            pos += 4;
          }
        }
      }

      offset = box.end;
    }

    // 提取样本数据
    let currentOffset = baseDataOffset + dataOffset;
    const trackId = 1; // 假设是第一个 track

    for (let i = 0; i < sampleCount; i++) {
      const size = sampleSizes[i] || defaultSampleSize;
      const duration = sampleDurations[i] || defaultSampleDuration;
      const flags = sampleFlags[i] || defaultSampleFlags;
      const keyframe = !(flags & 0x00010000);

      if (size > 0 && currentOffset + size <= mdatData.byteLength) {
        const sampleData = mdatData.slice(currentOffset, currentOffset + size);

        samples.push({
          data: sampleData,
          size,
          duration,
          keyframe,
          timestamp: samples.reduce((acc, s) => acc + s.duration, 0),
          codec: null,
          width: null,
          height: null,
          sampleRate: null,
          channels: null
        });
      }

      currentOffset += size;
    }

    return samples;
  }

  // 简化的合并方案 - 直接下载并让用户用 ffmpeg
  async function downloadAndSuggestMerge(streams, title, bvid) {
    const sanitizedTitle = title.replace(/[\/\\:*?"<>|]/g, '_').substring(0, 100);

    const videoBlob = new Blob([await fetchWithProgress(streams.video[0].url)], { type: 'video/mp4' });
    const audioBlob = new Blob([await fetchWithProgress(streams.audio[0].url)], { type: 'audio/mp4' });

    triggerDownload(videoBlob, `${sanitizedTitle}_video.mp4`);
    setTimeout(() => triggerDownload(audioBlob, `${sanitizedTitle}_audio.m4a`), 500);

    return true;
  }

  // ========== 视频信息获取 ==========

  function getVideoTitle() {
    const titleEl = document.querySelector('.video-title, h1');
    if (titleEl) return titleEl.textContent.trim();
    const metaTitle = document.querySelector('meta[property="og:title"]');
    if (metaTitle) return metaTitle.content;
    return document.title.replace('_哔哩哔哩_bilibili', '').trim();
  }

  function getBvid() {
    const match = window.location.pathname.match(/\/video\/(BV\w+)/);
    return match ? match[1] : null;
  }

  async function getCid(bvid) {
    try {
      const response = await fetch(`https://api.bilibili.com/x/player/pagelist?bvid=${bvid}`, {
        credentials: 'include'
      });
      const data = await response.json();
      if (data.code === 0 && data.data && data.data.length > 0) {
        return data.data[0].cid;
      }
    } catch (e) {
      console.error('[B站下载器] 获取cid失败:', e);
    }
    return null;
  }

  async function getPlayUrl(bvid, cid) {
    try {
      const url = `https://api.bilibili.com/x/player/playurl?bvid=${bvid}&cid=${cid}&qn=80&fnval=4048&fourk=1`;
      const response = await fetch(url, { credentials: 'include' });
      const data = await response.json();
      if (data.code === 0) return data.data;
    } catch (e) {
      console.error('[B站下载器] 获取播放地址失败:', e);
    }
    return null;
  }

  function parseStreams(playData) {
    const streams = { video: [], audio: [] };
    if (!playData) return streams;

    if (playData.dash) {
      const dash = playData.dash;

      if (dash.video && dash.video.length > 0) {
        dash.video.forEach((v) => {
          const qualityMap = {
            127: '8K HDR', 126: 'Dolby', 125: 'HDR', 120: '4K',
            116: '1080P 60帧', 112: '1080P+', 80: '1080P',
            74: '720P 60帧', 64: '720P', 32: '480P', 16: '360P'
          };
          streams.video.push({
            id: v.id,
            quality: qualityMap[v.id] || `${v.id}P`,
            codec: v.codecs || 'unknown',
            width: v.width,
            height: v.height,
            url: v.baseUrl || v.base_url
          });
        });
      }

      if (dash.audio && dash.audio.length > 0) {
        dash.audio.forEach((a) => {
          const qualityMap = { 30280: '192kbps', 30232: '128kbps', 30216: '64kbps' };
          streams.audio.push({
            id: a.id,
            quality: qualityMap[a.id] || `${a.id}kbps`,
            codec: a.codecs || 'unknown',
            url: a.baseUrl || a.base_url
          });
        });
      }
    }
    return streams;
  }

  // ========== UI ==========

  function createDownloadButton() {
    const btn = document.createElement('button');
    btn.className = DOWNLOAD_BTN_CLASS;
    btn.innerHTML = `
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
        <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
        <polyline points="7 10 12 15 17 10"/>
        <line x1="12" y1="15" x2="12" y2="3"/>
      </svg>
      下载
    `;
    btn.title = '下载此视频';
    return btn;
  }

  function createDownloadPanel(title, streams, bvid) {
    const overlay = document.createElement('div');
    overlay.className = OVERLAY_CLASS;
    overlay.addEventListener('click', closePanel);

    const panel = document.createElement('div');
    panel.className = PANEL_CLASS;

    const bestVideo = streams.video[0];
    const bestAudio = streams.audio[0];

    let videoOptionsHtml = '';
    if (streams.video.length > 0) {
      streams.video.forEach((v, i) => {
        videoOptionsHtml += `
          <div class="bili-download-option">
            <div class="bili-download-option-info">
              <span class="bili-download-option-label">视频 - ${v.quality}</span>
              <span class="bili-download-option-desc">${v.width}x${v.height} · ${v.codec}</span>
            </div>
            <button class="bili-download-option-btn" data-type="video" data-index="${i}">下载</button>
          </div>
        `;
      });
    }

    let audioOptionsHtml = '';
    if (streams.audio.length > 0) {
      streams.audio.forEach((a, i) => {
        audioOptionsHtml += `
          <div class="bili-download-option">
            <div class="bili-download-option-info">
              <span class="bili-download-option-label">音频 - ${a.quality}</span>
              <span class="bili-download-option-desc">${a.codec}</span>
            </div>
            <button class="bili-download-option-btn" data-type="audio" data-index="${i}">下载</button>
          </div>
        `;
      });
    }

    panel.innerHTML = `
      <div class="bili-download-panel-header">
        <h3>下载视频</h3>
        <button class="bili-download-panel-close">&times;</button>
      </div>
      <div class="bili-download-panel-body">
        <div class="bili-download-panel-title">${title}</div>
        <div class="bili-download-options">
          <div class="bili-download-section-title">合并下载</div>
          ${bestVideo && bestAudio ? `
          <div class="bili-download-option bili-download-option-featured">
            <div class="bili-download-option-info">
              <span class="bili-download-option-label">
                <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2">
                  <polygon points="23 7 16 12 23 17 23 7"/>
                  <rect x="1" y="5" width="15" height="14" rx="2" ry="2"/>
                </svg>
                下载 MP4（视频+音频）
              </span>
              <span class="bili-download-option-desc">${bestVideo.quality} · 双击 .bat 自动合并</span>
            </div>
            <button class="bili-download-option-btn bili-download-option-btn-primary" data-type="mp4">下载</button>
          </div>
          ` : ''}
          ${bestAudio ? `
          <div class="bili-download-option bili-download-option-featured">
            <div class="bili-download-option-info">
              <span class="bili-download-option-label">
                <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2">
                  <path d="M9 18V5l12-2v13"/>
                  <circle cx="6" cy="18" r="3"/>
                  <circle cx="18" cy="16" r="3"/>
                </svg>
                下载音频
              </span>
              <span class="bili-download-option-desc">${bestAudio.quality}</span>
            </div>
            <button class="bili-download-option-btn bili-download-option-btn-primary" data-type="mp3">下载</button>
          </div>
          ` : ''}
          <div class="bili-download-section-title" style="margin-top: 16px;">单独下载</div>
          ${videoOptionsHtml}
          ${audioOptionsHtml ? `<div class="bili-download-section-title">音频流</div>${audioOptionsHtml}` : ''}
        </div>
        <div class="bili-download-progress" id="biliDownloadProgress"></div>
      </div>
    `;

    document.body.appendChild(overlay);
    document.body.appendChild(panel);

    panel.querySelector('.bili-download-panel-close').addEventListener('click', closePanel);

    panel.querySelectorAll('.bili-download-option-btn').forEach(btn => {
      btn.addEventListener('click', function() {
        const type = this.dataset.type;
        const index = parseInt(this.dataset.index);

        if (type === 'mp4') {
          downloadMp4(streams, title, bvid);
        } else if (type === 'mp3') {
          downloadAudio(streams, title, bvid);
        } else {
          const stream = type === 'video' ? streams.video[index] : streams.audio[index];
          downloadRaw(stream, title, type, bvid);
        }
      });
    });
  }

  function closePanel() {
    const overlay = document.querySelector('.' + OVERLAY_CLASS);
    const panel = document.querySelector('.' + PANEL_CLASS);
    if (overlay) overlay.remove();
    if (panel) panel.remove();
  }

  function updateProgress(message, type = 'loading', percent = null) {
    const progressEl = document.getElementById('biliDownloadProgress');
    if (!progressEl) return;

    progressEl.classList.add('show');
    progressEl.classList.remove('success', 'error');

    const icons = {
      loading: '<div class="bili-download-spinner"></div>',
      success: `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2">
        <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/>
        <polyline points="22 4 12 14.01 9 11.01"/>
      </svg>`,
      error: `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2">
        <circle cx="12" cy="12" r="10"/>
        <line x1="15" y1="9" x2="9" y2="15"/>
        <line x1="9" y1="9" x2="15" y2="15"/>
      </svg>`
    };

    let progressBar = '';
    if (percent !== null) {
      progressBar = `
        <div class="bili-download-progress-bar">
          <div class="bili-download-progress-bar-fill" style="width: ${percent}%"></div>
        </div>
        <span class="bili-download-progress-percent">${percent}%</span>
      `;
    }

    progressEl.classList.add(type);
    progressEl.innerHTML = `
      <div class="bili-download-progress-content">
        ${icons[type] || icons.loading}
        <span>${message}</span>
      </div>
      ${progressBar}
    `;
  }

  function disableButtons(disabled) {
    document.querySelectorAll('.bili-download-option-btn').forEach(b => b.disabled = disabled);
  }

  // ========== 下载功能 ==========

  async function downloadMp4(streams, title, bvid) {
    const sanitizedTitle = title.replace(/[\/\\:*?"<>|]/g, '_').substring(0, 100);

    try {
      disableButtons(true);

      updateProgress('正在下载视频流...', 'loading', 0);
      const videoData = await fetchWithProgress(streams.video[0].url, (percent) => {
        updateProgress('正在下载视频流...', 'loading', Math.round(percent * 0.45));
      });

      updateProgress('正在下载音频流...', 'loading', 45);
      const audioData = await fetchWithProgress(streams.audio[0].url, (percent) => {
        updateProgress('正在下载音频流...', 'loading', 45 + Math.round(percent * 0.45));
      });

      updateProgress('正在保存文件...', 'loading', 95);

      const videoFilename = `${sanitizedTitle}_video.mp4`;
      const audioFilename = `${sanitizedTitle}_audio.m4a`;
      const outputFilename = `${sanitizedTitle}.mp4`;

      // 下载视频和音频
      triggerDownload(new Blob([videoData], { type: 'video/mp4' }), videoFilename);
      setTimeout(() => {
        triggerDownload(new Blob([audioData], { type: 'audio/mp4' }), audioFilename);
      }, 500);

      // 生成合并脚本
      setTimeout(() => {
        const script = `@echo off
chcp 65001 >nul
echo 正在合并视频和音频...
ffmpeg -i "${videoFilename}" -i "${audioFilename}" -c copy "${outputFilename}"
if %errorlevel% equ 0 (
    echo 合并完成！输出文件: ${outputFilename}
    del "${videoFilename}"
    del "${audioFilename}"
    echo 已删除临时文件
) else (
    echo 合并失败，请确保已安装 ffmpeg
)
pause`;
        const scriptBlob = new Blob([script], { type: 'text/plain;charset=utf-8' });
        triggerDownload(scriptBlob, `合并_${sanitizedTitle}.bat`);
      }, 1000);

      updateProgress('下载完成！双击 .bat 文件自动合并', 'success');
    } catch (error) {
      console.error('[B站下载器] 下载失败:', error);
      updateProgress('下载失败: ' + error.message, 'error');
    } finally {
      disableButtons(false);
    }
  }

  async function downloadAudio(streams, title, bvid) {
    const sanitizedTitle = title.replace(/[\/\\:*?"<>|]/g, '_').substring(0, 100);

    try {
      disableButtons(true);

      updateProgress('正在下载音频...', 'loading', 0);
      const audioData = await fetchWithProgress(streams.audio[0].url, (percent) => {
        updateProgress('正在下载音频...', 'loading', percent);
      });

      const blob = new Blob([audioData], { type: 'audio/mp4' });
      triggerDownload(blob, `${sanitizedTitle}_audio.m4a`);

      updateProgress('下载完成！', 'success');
      setTimeout(closePanel, 1500);
    } catch (error) {
      console.error('[B站下载器] 音频下载失败:', error);
      updateProgress('下载失败: ' + error.message, 'error');
    } finally {
      disableButtons(false);
    }
  }

  async function downloadRaw(stream, title, type, bvid) {
    const sanitizedTitle = title.replace(/[\/\\:*?"<>|]/g, '_').substring(0, 100);
    const ext = type === 'video' ? 'm4s' : 'm4a';
    const filename = `${sanitizedTitle}_${type}_${bvid}.${ext}`;

    try {
      disableButtons(true);

      updateProgress('正在下载...', 'loading', 0);
      const data = await fetchWithProgress(stream.url, (percent) => {
        updateProgress('正在下载...', 'loading', percent);
      });

      const blob = new Blob([data]);
      triggerDownload(blob, filename);

      updateProgress('下载完成！', 'success');
      setTimeout(closePanel, 1500);
    } catch (error) {
      console.error('[B站下载器] 下载失败:', error);
      updateProgress('下载失败: ' + error.message, 'error');
    } finally {
      disableButtons(false);
    }
  }

  // ========== 注入逻辑 ==========

  function injectDownloadButton() {
    if (document.querySelector('.' + DOWNLOAD_BTN_CLASS)) return;

    const selectors = [
      '.video-toolbar-container .toolbar-left',
      '.ops .toolbar-left',
      '.video-toolbar .toolbar-left',
      '#danmukuBox .toolbar-left',
      '.tool-bar .left'
    ];

    let toolbar = null;
    for (const selector of selectors) {
      toolbar = document.querySelector(selector);
      if (toolbar) break;
    }

    if (!toolbar) {
      const titleArea = document.querySelector('.video-title, h1');
      if (titleArea) {
        const btn = createDownloadButton();
        btn.style.marginLeft = '16px';
        titleArea.appendChild(btn);
        bindDownloadEvent(btn);
        return;
      }
      return;
    }

    const btn = createDownloadButton();
    toolbar.appendChild(btn);
    bindDownloadEvent(btn);
  }

  function bindDownloadEvent(btn) {
    btn.addEventListener('click', async function(e) {
      e.preventDefault();
      e.stopPropagation();

      btn.disabled = true;
      btn.textContent = '解析中...';

      try {
        const bvid = getBvid();
        if (!bvid) {
          alert('无法获取视频BV号');
          return;
        }

        const title = getVideoTitle();
        const cid = await getCid(bvid);

        if (!cid) {
          alert('无法获取视频信息');
          return;
        }

        const playData = await getPlayUrl(bvid, cid);

        if (!playData) {
          alert('无法获取播放地址，请确保已登录B站账号');
          return;
        }

        const streams = parseStreams(playData);
        createDownloadPanel(title, streams, bvid);

      } catch (error) {
        console.error('[B站下载器] 错误:', error);
        alert('解析失败: ' + error.message);
      } finally {
        btn.disabled = false;
        btn.innerHTML = `
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
            <polyline points="7 10 12 15 17 10"/>
            <line x1="12" y1="15" x2="12" y2="3"/>
          </svg>
          下载
        `;
      }
    });
  }

  function init() {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', injectDownloadButton);
    } else {
      setTimeout(injectDownloadButton, 1000);
    }

    let lastUrl = location.href;
    const observer = new MutationObserver(() => {
      if (location.href !== lastUrl) {
        lastUrl = location.href;
        setTimeout(injectDownloadButton, 1500);
      }
    });

    observer.observe(document.body, { childList: true, subtree: true });
  }

  init();
})();
