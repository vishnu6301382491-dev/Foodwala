/**
 * server/whatsapp/services/mediaService.js
 * Handles WhatsApp Cloud API Media Downloads (e.g. Payment Screenshots, Receipts)
 */

const fs = require('fs');
const path = require('path');
const axios = require('axios');

class MediaService {
  constructor() {
    this.uploadDir = path.join(__dirname, '../../../uploads/screenshots');
    if (!fs.existsSync(this.uploadDir)) {
      fs.mkdirSync(this.uploadDir, { recursive: true });
    }
  }

  /**
   * Downloads an image from Meta WhatsApp Business Cloud API by Media ID
   * @param {string} mediaId - Meta media ID
   * @param {string} targetFilename - Local filename
   * @returns {Promise<string|null>} Relative web URL e.g. /uploads/screenshots/...
   */
  async downloadMedia(mediaId, targetFilename) {
    const token = process.env.WHATSAPP_ACCESS_TOKEN || process.env.META_ACCESS_TOKEN || process.env.WHATSAPP_TOKEN;
    if (!token || !mediaId) {
      console.warn('[MediaService] Token or MediaId missing. Cannot download media.');
      return null;
    }

    try {
      // Step 1: Query Graph API for binary media URL
      const metaRes = await axios.get(`https://graph.facebook.com/v21.0/${mediaId}`, {
        headers: { Authorization: `Bearer ${token}` },
        timeout: 10000
      });

      const mediaUrl = metaRes.data?.url;
      if (!mediaUrl) {
        console.warn('[MediaService] Meta did not return a valid download URL for media:', mediaId);
        return null;
      }

      // Step 2: Download raw binary stream from Meta CDN
      const safeFilename = targetFilename.replace(/[^a-zA-Z0-9_.-]/g, '_');
      const localPath = path.join(this.uploadDir, safeFilename);
      const writer = fs.createWriteStream(localPath);

      const response = await axios.get(mediaUrl, {
        headers: {
          Authorization: `Bearer ${token}`,
          'User-Agent': 'FoodWala-Cloud-Backend/1.0'
        },
        responseType: 'stream',
        timeout: 15000
      });

      response.data.pipe(writer);

      return new Promise((resolve) => {
        writer.on('finish', () => {
          console.log(`📸 [MediaService] Payment screenshot saved: ${localPath}`);
          resolve(`/uploads/screenshots/${safeFilename}`);
        });
        writer.on('error', (writeErr) => {
          console.error('[MediaService] Stream write error:', writeErr.message);
          resolve(null);
        });
      });
    } catch (err) {
      console.warn('[MediaService] Failed to download media:', err.response?.data || err.message);
      return null;
    }
  }
}

module.exports = new MediaService();
