// Platform presets for the Restream page. rtmpUrl is the base; the user supplies
// their per-platform stream key. 'custom' lets users target any RTMP endpoint.
// addressHint: the platform gives every streamer their own address, so there is none to fill in; the page shows
// this line under the empty field instead.
export const PLATFORMS = {
  twitch:    { name: 'Twitch',          rtmpUrl: 'rtmp://ingest.global-contribute.live-video.net/app', keyPlaceholder: 'live_xxxxxxxxx_xxxxxxxx', helpUrl: 'https://dashboard.twitch.tv/settings/stream' },
  youtube:   { name: 'YouTube',         rtmpUrl: 'rtmp://a.rtmp.youtube.com/live2',                    keyPlaceholder: 'xxxx-xxxx-xxxx-xxxx-xxxx', helpUrl: 'https://studio.youtube.com' },
  kick:      { name: 'Kick',            rtmpUrl: 'rtmps://fa723fc1b171.global-contribute.live-video.net/app', keyPlaceholder: 'sk_us-west-2_xxx', helpUrl: 'https://kick.com/dashboard/settings/stream' },
  instagram: { name: 'Instagram',       rtmpUrl: 'rtmps://live-upload.instagram.com:443/rtmp',         keyPlaceholder: 'IGxxxxxxxxxx', helpUrl: 'https://www.instagram.com' },
  tiktok:    { name: 'TikTok',          rtmpUrl: '',                                                   keyPlaceholder: 'stream-xxxxxxxxxx', helpUrl: 'https://livecenter.tiktok.com/producer',
    addressHint: 'TikTok gives you your own server address. Open TikTok LIVE Producer on a computer and copy the server URL and the stream key from there. Only accounts TikTok lets stream from other programs have them, and the key is usually new for every LIVE.' },
  twitter:   { name: 'X (Twitter)',     rtmpUrl: '',                                                   keyPlaceholder: 'xxxxxxxx', helpUrl: 'https://studio.x.com/live',
    addressHint: 'X gives you your own server address. Create an RTMP source in X Live Studio and copy its RTMPS URL and stream key from there.' },
  facebook:  { name: 'Facebook Gaming', rtmpUrl: 'rtmps://live-api-s.facebook.com:443/rtmp',           keyPlaceholder: 'FB-xxxxxxxx-x', helpUrl: 'https://www.facebook.com/live/producer' },
  custom:    { name: 'Custom RTMP',     rtmpUrl: '',                                                   keyPlaceholder: '', helpUrl: null }
};

export function getPreset(platform) {
  return PLATFORMS[platform] || null;
}

export function isKnownPlatform(platform) {
  return Object.prototype.hasOwnProperty.call(PLATFORMS, platform);
}
