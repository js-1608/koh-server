import nodemailer from 'nodemailer';
import { getEffectiveSmtpSettings, getCompanySettings } from './storeService';

const createSmtpTransporter = () => {
  const smtp = getEffectiveSmtpSettings();
  if (!smtp.host || !smtp.user || !smtp.pass) {
    throw new Error(
      'SMTP credentials are not configured. Please enter SMTP Host, Username, and Password in Admin -> Settings.'
    );
  }

  const transporter = nodemailer.createTransport({
    host: smtp.host,
    port: smtp.port,
    secure: smtp.secure,
    auth: {
      user: smtp.user,
      pass: smtp.pass
    }
  });

  return { transporter, smtp };
};

export const sendOtpEmail = async ({
  toEmail,
  userName,
  otpCode,
  appLabel
}: {
  toEmail: string;
  userName?: string;
  otpCode: string;
  appLabel: string;
}) => {
  const { transporter, smtp } = createSmtpTransporter();
  const company = getCompanySettings();
  const brand = company.companyName || 'KOH Foods ERP';
  const greetingName = userName || toEmail;

  const html = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 520px; margin: 0 auto; border: 1px solid #e5e7eb; border-radius: 12px; overflow: hidden; background: #ffffff;">
      <div style="background: #483050; color: #ffffff; padding: 20px 24px;">
        <div style="font-size: 20px; font-weight: 800; letter-spacing: -0.3px;">koh<span style="color: #c99a3d;">!</span> ${appLabel}</div>
        <div style="font-size: 12px; color: #dfd2e4; margin-top: 2px;">${brand}</div>
      </div>
      <div style="padding: 24px; color: #1f2937; font-size: 14px; line-height: 1.55;">
        <p style="margin: 0 0 12px;">Hello <strong>${greetingName}</strong>,</p>
        <p style="margin: 0 0 16px;">Use the one-time verification code below to sign in to <strong>${appLabel}</strong>:</p>
        <div style="background: #faf8f6; border: 2px dashed #483050; border-radius: 10px; padding: 16px; text-align: center; margin: 16px 0;">
          <div style="font-size: 11px; text-transform: uppercase; letter-spacing: 1.5px; color: #6b7280; margin-bottom: 6px;">Login OTP Code</div>
          <div style="font-family: monospace; font-size: 32px; font-weight: 900; letter-spacing: 8px; color: #483050;">${otpCode}</div>
        </div>
        <p style="margin: 0 0 8px; font-size: 12px; color: #6b7280;">This code expires in <strong>10 minutes</strong>. Do not share it with anyone.</p>
        ${company.factoryAddress ? `<p style="margin: 16px 0 0; font-size: 11px; color: #9ca3af; border-top: 1px solid #f3f4f6; padding-top: 10px;">${company.factoryAddress}</p>` : ''}
      </div>
    </div>
  `;

  const info = await transporter.sendMail({
    from: `"${smtp.fromName}" <${smtp.fromEmail}>`,
    to: toEmail,
    subject: `${otpCode} is your ${appLabel} Login OTP`,
    text: `Hello ${greetingName},\n\nYour ${appLabel} Login OTP is: ${otpCode}\nThis code expires in 10 minutes.\n\n- ${brand}`,
    html
  });

  return info;
};

export const sendTestSmtpEmail = async (toEmail: string) => {
  const { transporter, smtp } = createSmtpTransporter();
  await transporter.verify();

  const company = getCompanySettings();
  const info = await transporter.sendMail({
    from: `"${smtp.fromName}" <${smtp.fromEmail}>`,
    to: toEmail,
    subject: `SMTP Test Successful · ${company.companyName || 'KOH Foods ERP'}`,
    text: `Your SMTP configuration (${smtp.host}:${smtp.port}) is verified and ready to deliver production OTP login emails.`
  });

  return info;
};
