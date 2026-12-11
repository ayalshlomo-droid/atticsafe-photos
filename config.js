// AtticSafe Photos — settings for the phone app.
// Paste your Apps Script "Web app URL" between the quotes (it ends with /exec).
window.ATTICSAFE_CONFIG = {
  API_URL: 'https://script.google.com/macros/s/AKfycbxkoZ6xv7y1v-ujue3tdEuCuC4GmurOBNb_Is5B7HYXIyYapoAfuDGfiCE1mFfJEvmt/exec',

  // Photo size before upload. 1600 px on the long side ≈ 250–450 KB per photo.
  MAX_PHOTO_SIZE: 1600,
  JPEG_QUALITY: 0.8,

  // Where customer links point. Empty = same address as this app (…/v#code).
  CUSTOMER_LINK_BASE: 'https://photos.atticsafe.com/v',
};
