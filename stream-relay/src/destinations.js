'use strict';

function buildDestinationUrl(dest) {
  const base = String(dest.rtmp_url || '').replace(/\/+$/, '');
  const key = String(dest.dest_stream_key || '').trim();
  return key ? `${base}/${key}` : base;
}

// stdout carries ffmpeg's progress reports (src/multistream.js reads them to know data is flowing), stderr only errors.
// -rw_timeout: a destination that stops taking data without closing the connection fails about a minute later, once the
// network buffers are full and 20 s have passed without room.
function buildFfmpegArgs(inputUrl, outputUrl) {
  return [
    '-hide_banner', '-loglevel', 'error', '-nostats', '-progress', 'pipe:1',
    '-i', inputUrl,
    '-c', 'copy',
    '-f', 'flv',
    '-flvflags', 'no_duration_filesize',
    '-rw_timeout', '20000000',
    outputUrl
  ];
}

module.exports = { buildDestinationUrl, buildFfmpegArgs };
