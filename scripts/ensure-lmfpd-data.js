#!/usr/bin/env node
/**
 * 构建前确保离线模型指纹参考库 resources/lmfpd/data.bin 存在且 SHA-256 与清单一致。
 * - 本地已存在且校验通过时直接跳过（不联网）。
 * - CI 或全新克隆环境缺失时，优先从锁定版本的 lmfpd-data npm CDN 使用 lmfpd-sdk 生成 data.bin 并核对 SHA-256。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { pathToFileURL } = require('url');

const ROOT_DIR = path.resolve(__dirname, '..');
const MANIFEST_PATH = path.join(ROOT_DIR, 'resources', 'lmfpd', 'data-manifest.json');
const DATA_BIN_PATH = path.join(ROOT_DIR, 'resources', 'lmfpd', 'data.bin');

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex').toLowerCase();
}

async function loadSdk() {
  try {
    return await import('lmfpd-sdk');
  } catch {
    const fallback = path.join(ROOT_DIR, 'node_modules', 'lmfpd-sdk', 'index.js');
    return await import(pathToFileURL(fallback).href);
  }
}

async function main() {
  if (!fs.existsSync(MANIFEST_PATH)) {
    throw new Error(`缺少清单文件：${MANIFEST_PATH}`);
  }
  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  const expectedSha = String(manifest.dataBinSha256 || '').trim().toLowerCase();
  if (!expectedSha) {
    throw new Error('data-manifest.json 缺少 dataBinSha256');
  }

  const targetPath = process.env.HAKIMI_ENSURE_DATA_TARGET
    ? path.resolve(process.env.HAKIMI_ENSURE_DATA_TARGET)
    : DATA_BIN_PATH;

  if (fs.existsSync(targetPath)) {
    const currentSha = sha256File(targetPath);
    if (currentSha === expectedSha) {
      console.log(`[ensure-lmfpd-data] 已存在且 SHA-256 校验通过（${currentSha.slice(0, 12)}…）`);
      return;
    }
    console.warn(`[ensure-lmfpd-data] 本地 data.bin 校验不匹配（${currentSha.slice(0, 12)} != ${expectedSha.slice(0, 12)}），准备重新拉取…`);
  }

  const pkg = String(manifest.dataPackage || 'lmfpd-data').trim();
  const ver = String(manifest.dataPackageVersion || '').trim();
  const pinnedSources = [];
  if (pkg && ver) {
    pinnedSources.push(`https://cdn.jsdelivr.net/npm/${pkg}@${ver}/`);
    pinnedSources.push(`https://unpkg.com/${pkg}@${ver}/`);
    pinnedSources.push(`https://cdn.jsdmirror.com/npm/${pkg}@${ver}/`);
  }
  for (const s of (Array.isArray(manifest.sources) ? manifest.sources : [])) {
    const norm = String(s || '').trim();
    if (norm && !pinnedSources.includes(norm)) pinnedSources.push(norm);
  }
  if (pinnedSources.length === 0) {
    throw new Error('未找到可用的 lmfpd-data 数据源');
  }

  const sdk = await loadSdk();
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.${crypto.randomBytes(4).toString('hex')}.tmp`;

  try {
    console.log(`[ensure-lmfpd-data] 正在通过 lmfpd-sdk 拉取锁定版本参考库（${pkg}@${ver || 'latest'}）…`);
    await sdk.loadDetector({
      source: pinnedSources,
      cache: tmpPath,
      ttl: 0
    });
    if (!fs.existsSync(tmpPath)) {
      throw new Error('SDK 未生成参考库缓存文件');
    }
    const actualSha = sha256File(tmpPath);
    if (actualSha !== expectedSha) {
      throw new Error(`SHA-256 校验不匹配（got ${actualSha}, expected ${expectedSha}）`);
    }
    fs.renameSync(tmpPath, targetPath);
    console.log(`[ensure-lmfpd-data] 拉取并校验成功（SHA-256 ${actualSha.slice(0, 12)}…）`);
  } finally {
    try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch {}
  }
}

main().catch((err) => {
  console.error(`[ensure-lmfpd-data] 失败：${err.message}`);
  process.exit(1);
});
