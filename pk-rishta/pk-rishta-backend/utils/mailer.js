const https = require('https');
const nodemailer = require('nodemailer');
const { isProduction } = require('../middleware/security');

const SMTP_HOST = process.env.SMTP_HOST || 'smtp.gmail.com';
const SMTP_PORT = parseInt(process.env.SMTP_PORT || '587', 10);
const SMTP_USER = (process.env.SMTP_USER || '').trim();
const SMTP_PASS = (process.env.SMTP_PASS || '').replace(/\s+/g, '');
const SMTP_FROM = process.env.SMTP_FROM || SMTP_USER || 'Hum Rishta <noreply@humrishta.com>';
const BREVO_API_KEY = (process.env.BREVO_API_KEY || '').trim();

let transporter;

function looksLikeGmailAppPassword(pass) {
  return /^[a-z]{16}$/i.test(String(pass || '').replace(/\s+/g, ''));
}

function parseFromAddress(from) {
  const raw = String(from || '').trim();
  const match = raw.match(/^(.*)<([^>]+)>$/);
  if (match) {
    return {
      name: match[1].trim().replace(/^"|"$/g, '') || 'Hum Rishta',
      email: match[2].trim(),
    };
  }
  if (raw.includes('@')) {
    return { name: 'Hum Rishta', email: raw };
  }
  return { name: 'Hum Rishta', email: SMTP_USER || 'noreply@humrishta.com' };
}

function warnIfSmtpMisconfigured() {
  if (BREVO_API_KEY) {
    console.log('[mailer] Using Brevo HTTPS API for outbound email (bypasses SMTP port blocks).');
    return;
  }
  if (!SMTP_USER || !SMTP_PASS) {
    console.warn(
      '[mailer] No BREVO_API_KEY and SMTP_USER/SMTP_PASS missing — OTP emails will not send.'
    );
    return;
  }
  console.warn(
    '[mailer] Using SMTP. On hosts that intercept port 587/465, set BREVO_API_KEY instead.'
  );
  if (/gmail\.com$/i.test(SMTP_HOST) && !looksLikeGmailAppPassword(SMTP_PASS)) {
    console.warn(
      '[mailer] Gmail will reject a normal account password. Create an App Password ' +
        '(Google Account → Security → 2-Step Verification → App passwords) and set SMTP_PASS in .env.'
    );
  }
}

function getTransporter() {
  if (transporter) return transporter;
  if (!SMTP_USER || !SMTP_PASS) {
    return null;
  }
  transporter = nodemailer.createTransport({
    host: SMTP_HOST,
    port: SMTP_PORT,
    secure: SMTP_PORT === 465,
    auth: {
      user: SMTP_USER,
      pass: SMTP_PASS,
    },
    tls: {
      rejectUnauthorized: false,
    },
  });
  return transporter;
}

function smtpHelpMessage(errMessage) {
  return errMessage || 'Email send failed';
}

function sendViaBrevoApi({ to, subject, text, html }) {
  const sender = parseFromAddress(SMTP_FROM);
  const payload = JSON.stringify({
    sender: { name: sender.name, email: sender.email },
    to: [{ email: to }],
    subject,
    htmlContent: html || undefined,
    textContent: text || undefined,
  });

  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: 'api.brevo.com',
        path: '/v3/smtp/email',
        method: 'POST',
        headers: {
          accept: 'application/json',
          'api-key': BREVO_API_KEY,
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
        },
      },
      (res) => {
        let body = '';
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('end', () => {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            let messageId = 'n/a';
            try {
              messageId = JSON.parse(body).messageId || messageId;
            } catch {
              /* ignore */
            }
            resolve({ queued: true, messageId });
            return;
          }
          let detail = body;
          try {
            const parsed = JSON.parse(body);
            detail = parsed.message || parsed.error || body;
          } catch {
            /* ignore */
          }
          const err = new Error(`Brevo API ${res.statusCode}: ${detail}`);
          err.status = 503;
          reject(err);
        });
      }
    );

    req.on('error', (err) => {
      const wrapped = new Error(err.message || 'Brevo API request failed');
      wrapped.status = 503;
      wrapped.cause = err;
      reject(wrapped);
    });

    req.write(payload);
    req.end();
  });
}

async function sendViaSmtp({ to, subject, text, html }) {
  const tx = getTransporter();
  if (!tx) {
    const msg =
      'Email service is not configured. Set BREVO_API_KEY (recommended on cPanel) or SMTP_USER / SMTP_PASS.';
    if (!isProduction) {
      console.warn(`[mailer] ${msg}\nWould send to ${to}:\n${text}`);
    }
    const err = new Error(msg);
    err.status = 503;
    throw err;
  }

  const info = await tx.sendMail({
    from: SMTP_FROM,
    to,
    subject,
    text,
    html,
  });
  return { queued: true, messageId: info.messageId };
}

async function sendMail({ to, subject, text, html }) {
  try {
    const result = BREVO_API_KEY
      ? await sendViaBrevoApi({ to, subject, text, html })
      : await sendViaSmtp({ to, subject, text, html });
    console.log(`[mailer] sent to ${to} id=${result.messageId || 'n/a'}`);
    return result;
  } catch (err) {
    console.error('[mailer] send failed:', err.message);
    if (!isProduction) {
      console.warn(`[mailer] OTP email body (not delivered) for ${to}:\n${text}`);
    }
    if (err.status) throw err;
    const wrapped = new Error(smtpHelpMessage(err.message));
    wrapped.status = 503;
    wrapped.cause = err;
    throw wrapped;
  }
}

async function sendOtpEmail({ to, code, purpose }) {
  const isReset = purpose === 'password_reset';
  const title = isReset ? 'Password Reset OTP' : 'Email Verification OTP';
  const action = isReset
    ? 'Use this code to reset your Hum Rishta password.'
    : 'Use this code to verify your Hum Rishta account.';

  const text = [
    `Hum Rishta — ${title}`,
    '',
    action,
    '',
    `Your OTP: ${code}`,
    '',
    'This code expires in 10 minutes.',
    'If you did not request this, you can ignore this email.',
  ].join('\n');

  const html = `
    <div style="font-family:Segoe UI,Arial,sans-serif;max-width:520px;margin:0 auto;padding:24px;background:#fff8f3;border:1px solid #f0ddd0;border-radius:16px;">
      <h2 style="color:#9B1B30;margin:0 0 8px;">Hum Rishta</h2>
      <p style="color:#2D1B1B;font-size:16px;margin:0 0 16px;"><strong>${title}</strong></p>
      <p style="color:#7A6363;margin:0 0 20px;">${action}</p>
      <div style="letter-spacing:8px;font-size:28px;font-weight:700;color:#9B1B30;background:#fff;border:1px dashed #D4AF37;border-radius:12px;padding:16px;text-align:center;">
        ${code}
      </div>
      <p style="color:#7A6363;font-size:13px;margin:20px 0 0;">This code expires in 10 minutes. Do not share it with anyone.</p>
    </div>
  `;

  return sendMail({ to, subject: `Hum Rishta — ${title}`, text, html });
}

module.exports = { sendMail, sendOtpEmail, smtpHelpMessage, warnIfSmtpMisconfigured };
