// =========================================================
// 口语评测后端代理（Render.com 部署版）
// 功能：
//   1. 接收前端上传的录音（webm/mp4等格式）
//   2. 用 ffmpeg 转码成腾讯云要求的格式（16k/16bit/单声道 wav）
//   3. 调用腾讯云"口语评测（新版）"接口
//   4. 把结果转换成前端需要的统一格式，返回
// =========================================================

const crypto = require('crypto');
const https = require('https');
const express = require('express');
const multer = require('multer');
const ffmpeg = require('fluent-ffmpeg');
const ffmpegPath = require('ffmpeg-static');
const fs = require('fs');
const os = require('os');
const path = require('path');

ffmpeg.setFfmpegPath(ffmpegPath);

// ---------------------------------------------------------
// 密钥从环境变量读取，不要硬编码在这里
// 部署到 Render 后，在网页的 Environment 设置里填入：
//   TENCENT_SECRET_ID
//   TENCENT_SECRET_KEY
// ---------------------------------------------------------
const SECRET_ID  = process.env.TENCENT_SECRET_ID  || '';
const SECRET_KEY = process.env.TENCENT_SECRET_KEY || '';

const ENDPOINT = 'soe.tencentcloudapi.com';
const SERVICE  = 'soe';
const ACTION   = 'TransmitOralProcessWithInit';
const VERSION  = '2018-07-24';

// =========================================================
// 腾讯云 TC3-HMAC-SHA256 签名（官方标准实现）
// =========================================================
function sha256(message, secret = '', encoding) {
  return crypto.createHmac('sha256', secret).update(message).digest(encoding);
}
function getHash(message, encoding = 'hex') {
  return crypto.createHash('sha256').update(message).digest(encoding);
}
function getDate(timestamp) {
  const d = new Date(timestamp * 1000);
  const y = d.getUTCFullYear();
  const m = ('0' + (d.getUTCMonth() + 1)).slice(-2);
  const day = ('0' + d.getUTCDate()).slice(-2);
  return `${y}-${m}-${day}`;
}

function buildSignedRequest(payloadObj) {
  const timestamp = Math.floor(Date.now() / 1000);
  const date = getDate(timestamp);
  const payload = JSON.stringify(payloadObj);

  const hashedPayload = getHash(payload);
  const canonicalHeaders =
    `content-type:application/json\nhost:${ENDPOINT}\nx-tc-action:${ACTION.toLowerCase()}\n`;
  const signedHeaders = 'content-type;host;x-tc-action';
  const canonicalRequest =
    `POST\n/\n\n${canonicalHeaders}\n${signedHeaders}\n${hashedPayload}`;

  const algorithm = 'TC3-HMAC-SHA256';
  const credentialScope = `${date}/${SERVICE}/tc3_request`;
  const stringToSign =
    `${algorithm}\n${timestamp}\n${credentialScope}\n${getHash(canonicalRequest)}`;

  const kDate = sha256(date, 'TC3' + SECRET_KEY);
  const kService = sha256(SERVICE, kDate);
  const kSigning = sha256('tc3_request', kService);
  const signature = sha256(stringToSign, kSigning, 'hex');

  const authorization =
    `${algorithm} Credential=${SECRET_ID}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  return { payload, timestamp, authorization };
}

function callTencentSOE(payloadObj) {
  return new Promise((resolve, reject) => {
    const { payload, timestamp, authorization } = buildSignedRequest(payloadObj);
    const options = {
      hostname: ENDPOINT,
      method: 'POST',
      path: '/',
      headers: {
        'Content-Type': 'application/json',
        'Host': ENDPOINT,
        'X-TC-Action': ACTION,
        'X-TC-Timestamp': timestamp,
        'X-TC-Version': VERSION,
        'Authorization': authorization,
        'Content-Length': Buffer.byteLength(payload),
      },
    };
    const req = https.request(options, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => {
        try { resolve(JSON.parse(data)); }
        catch (e) { reject(new Error('腾讯云返回解析失败: ' + data)); }
      });
    });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

// =========================================================
// 音频转码：任意格式 → 16k采样率 / 16bit / 单声道 wav
// =========================================================
function transcodeToWav(inputBuffer, inputExt) {
  return new Promise((resolve, reject) => {
    const tmpDir = os.tmpdir();
    const inputPath = path.join(tmpDir, `in_${Date.now()}.${inputExt}`);
    const outputPath = path.join(tmpDir, `out_${Date.now()}.wav`);

    fs.writeFileSync(inputPath, inputBuffer);

    ffmpeg(inputPath)
      .audioFrequency(16000)
      .audioChannels(1)
      .audioCodec('pcm_s16le')
      .format('wav')
      .on('end', () => {
        const outputBuffer = fs.readFileSync(outputPath);
        fs.unlinkSync(inputPath);
        fs.unlinkSync(outputPath);
        resolve(outputBuffer);
      })
      .on('error', (err) => {
        try { fs.unlinkSync(inputPath); } catch (e) {}
        try { fs.unlinkSync(outputPath); } catch (e) {}
        reject(err);
      })
      .save(outputPath);
  });
}

// =========================================================
// 把腾讯云返回结果转换成前端需要的统一格式
// =========================================================
function formatResult(raw) {
  const resp = raw.Response || {};

  if (resp.Error) {
    return { error: true, message: resp.Error.Message || '评测服务返回错误' };
  }

  const words = (resp.Words || []).map((w) => {
    const score = Math.round(w.PronAccuracy ?? 0);
    const isError = w.MatchTag !== 0 || score < 60;
    return {
      word: w.Word || '',
      score: score < 0 ? 0 : score,
      is_error: isError,
    };
  });

  const overall = Math.round(resp.PronAccuracy ?? 0);

  return {
    overall_score: overall < 0 ? 0 : overall,
    words,
  };
}

function uuid() {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

// =========================================================
// Web服务
// =========================================================
const app = express();
const upload = multer({ storage: multer.memoryStorage() });

app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.sendStatus(200);
  next();
});

app.post('/api/evaluate', upload.single('audio'), async (req, res) => {
  try {
    const text = req.body.text;
    const audioFile = req.file;

    if (!text || !audioFile) {
      return res.status(400).json({ error: true, message: '缺少 text 或 audio 参数' });
    }

    // 根据上传文件的mimetype猜测扩展名，供ffmpeg识别输入格式
    let ext = 'webm';
    if (audioFile.mimetype.includes('mp4')) ext = 'mp4';
    else if (audioFile.mimetype.includes('webm')) ext = 'webm';
    else if (audioFile.mimetype.includes('ogg')) ext = 'ogg';

    // ---- 转码 ----
    const wavBuffer = await transcodeToWav(audioFile.buffer, ext);
    const base64Audio = wavBuffer.toString('base64');

    // ---- 调用腾讯云 ----
    const payloadObj = {
      SeqId: 1,
      IsEnd: 1,
      VoiceFileType: 2,      // 2 = wav
      VoiceEncodeType: 1,    // 1 = pcm
      ServerType: 0,         // 0 = 英文
      SessionId: uuid(),
      RefText: text,
      WorkMode: 1,           // 1 = 非流式一次性评估
      EvalMode: 1,           // 1 = 句子模式
      ScoreCoeff: 1.0,
      UserVoiceData: base64Audio,
    };

    const rawResult = await callTencentSOE(payloadObj);
    const result = formatResult(rawResult);

    res.json(result);
  } catch (err) {
    console.error('评测出错:', err);
    res.status(500).json({ error: true, message: err.message || '服务器内部错误' });
  }
});

app.get('/', (req, res) => {
  res.send('Speech evaluate backend is running.');
});

const PORT = process.env.PORT || 10000;
app.listen(PORT, () => {
  console.log(`Server listening on port ${PORT}`);
});
