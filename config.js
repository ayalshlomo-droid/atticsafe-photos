// AtticSafe Photos — settings for the phone app.
// Paste your Apps Script "Web app URL" between the quotes (it ends with /exec).
window.ATTICSAFE_CONFIG = {
  API_URL: 'https://script.google.com/macros/s/AKfycbxn7jdSmpARvE0FHrnoSFDi_GWCSBAnS1HeCEajC6fw3dRNKQRr7CBGvrfBmthdFlTI_Q/exec',

  // Photo size before upload. 1600 px on the long side ≈ 250–450 KB per photo.
  MAX_PHOTO_SIZE: 1600,
  JPEG_QUALITY: 0.8,

  // Where customer links point. Empty = same address as this app (…/v#code).
  CUSTOMER_LINK_BASE: 'https://photos.atticsafe.com/v',
};
