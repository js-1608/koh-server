import { Request, Response } from 'express';
import {
  memoryStore,
  saveStore,
  getCompanySettings,
  getEffectiveSmtpSettings,
  getSanitizedCompanySettings,
  LEGACY_PLACEHOLDER_FSSAI_NUMBERS
} from '../services/storeService';
import { sendTestSmtpEmail } from '../services/emailService';

// GET /api/settings/company
export const getCompanyProfile = async (_req: Request, res: Response) => {
  try {
    return res.json(getSanitizedCompanySettings());
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

// PUT /api/settings/company
export const updateCompanyProfile = async (req: Request, res: Response) => {
  try {
    const prev = getCompanySettings();
    const companyName = String(req.body.companyName ?? prev.companyName ?? '').trim() || 'Nurture Fields Industries Private Limited';
    const factoryAddress = String(req.body.factoryAddress ?? prev.factoryAddress ?? '').trim();
    const rawFssai = String(req.body.fssaiLicenseNumber ?? prev.fssaiLicenseNumber ?? '').replace(/[\s-]+/g, '').trim();
    const gstin = String(req.body.gstin ?? prev.gstin ?? '').trim().toUpperCase();
    const updatedBy = String(req.body.updatedBy || 'Admin').trim();

    if (rawFssai && !/^\d{14}$/.test(rawFssai)) {
      return res.status(400).json({
        error: 'FSSAI License Number must be an exact 14-digit number.'
      });
    }

    const nextSettings = {
      _id: 'company_profile_master',
      companyName,
      factoryAddress,
      fssaiLicenseNumber: rawFssai,
      gstin,
      smtp: prev.smtp,
      customDispatchChannels: prev.customDispatchChannels || [],
      updatedAt: new Date().toISOString(),
      updatedBy
    };

    memoryStore.companySettings = [nextSettings];
    saveStore('companySettings');

    let updatedSkusCount = 0;
    let updatedPackagingCount = 0;

    if (rawFssai) {
      const legacySet = new Set([
        ...LEGACY_PLACEHOLDER_FSSAI_NUMBERS,
        ...(prev.fssaiLicenseNumber ? [prev.fssaiLicenseNumber] : [])
      ]);

      if (Array.isArray(memoryStore.skus)) {
        memoryStore.skus.forEach(sku => {
          const cur = String(sku.fssaiLicenseNumber || '').trim();
          if (!cur || legacySet.has(cur)) {
            sku.fssaiLicenseNumber = rawFssai;
            updatedSkusCount += 1;
          }
        });
        if (updatedSkusCount > 0) saveStore('skus');
      }

      if (Array.isArray(memoryStore.packaging)) {
        memoryStore.packaging.forEach(pkg => {
          const cur = String(pkg.fssaiNumber || '').trim();
          if (!cur || legacySet.has(cur)) {
            pkg.fssaiNumber = rawFssai;
            updatedPackagingCount += 1;
          }
        });
        if (updatedPackagingCount > 0) saveStore('packaging');
      }

      if (Array.isArray(memoryStore.complianceTests)) {
        let updatedTests = 0;
        memoryStore.complianceTests.forEach((t: any) => {
          const cur = String(t.fssaiLicenseNumber || '').trim();
          if (!cur || legacySet.has(cur)) {
            t.fssaiLicenseNumber = rawFssai;
            updatedTests += 1;
          }
        });
        if (updatedTests > 0) saveStore('complianceTests');
      }
    }

    memoryStore.activityLogs.unshift({
      _id: `log_${Date.now()}`,
      module: 'Settings',
      action: 'company_settings_updated',
      title: 'Master Factory Settings Updated',
      description: `Updated Factory Address${rawFssai ? ` & FSSAI Lic: ${rawFssai}` : ''}${updatedSkusCount ? ` (${updatedSkusCount} SKUs synced)` : ''}.`,
      entityId: 'company_profile_master',
      userName: updatedBy,
      timestamp: new Date()
    });
    saveStore('activityLogs');

    return res.json({
      success: true,
      settings: getSanitizedCompanySettings(),
      updatedSkusCount,
      updatedPackagingCount
    });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

// PUT /api/settings/smtp
export const updateSmtpProfile = async (req: Request, res: Response) => {
  try {
    const prev = getCompanySettings();
    const prevSmtp = getEffectiveSmtpSettings();
    const host = String(req.body.host ?? prevSmtp.host ?? '').trim();
    const port = Math.max(1, Number(req.body.port ?? prevSmtp.port ?? 587) || 587);
    const secure = req.body.secure !== undefined ? Boolean(req.body.secure) : port === 465;
    const user = String(req.body.user ?? prevSmtp.user ?? '').trim();
    const incomingPass = req.body.pass !== undefined ? String(req.body.pass).trim() : '';
    const pass = incomingPass || prevSmtp.pass || '';
    const fromName = String(req.body.fromName ?? prevSmtp.fromName ?? prev.companyName ?? 'KOH Foods ERP').trim();
    const fromEmail = String(req.body.fromEmail ?? prevSmtp.fromEmail ?? user ?? '').trim();
    const updatedBy = String(req.body.updatedBy || 'Admin').trim();

    if (!host || !user || !pass) {
      return res.status(400).json({
        error: 'SMTP Host, Username/Email, and Password/App Password are required.'
      });
    }

    const nextSettings = {
      ...prev,
      _id: 'company_profile_master',
      smtp: {
        host,
        port,
        secure,
        user,
        pass,
        fromName,
        fromEmail
      },
      updatedAt: new Date().toISOString(),
      updatedBy
    };

    memoryStore.companySettings = [nextSettings];
    saveStore('companySettings');

    memoryStore.activityLogs.unshift({
      _id: `log_${Date.now()}`,
      module: 'Settings',
      action: 'smtp_settings_updated',
      title: 'SMTP Mail Credentials Updated',
      description: `Configured SMTP host ${host}:${port} (${user}) for production login OTP delivery.`,
      entityId: 'company_profile_master',
      userName: updatedBy,
      timestamp: new Date()
    });
    saveStore('activityLogs');

    return res.json({
      success: true,
      settings: getSanitizedCompanySettings()
    });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

// POST /api/settings/smtp/test
export const testSmtpProfile = async (req: Request, res: Response) => {
  try {
    const targetEmail = String(req.body.recipientEmail || req.body.email || '').trim();
    if (!targetEmail) {
      return res.status(400).json({ error: 'Recipient email address is required for SMTP test.' });
    }
    const info = await sendTestSmtpEmail(targetEmail);
    return res.json({
      success: true,
      message: `Test email sent successfully to ${targetEmail}.`,
      messageId: info.messageId
    });
  } catch (error: any) {
    return res.status(400).json({ error: error?.message || 'SMTP connection or send failed.' });
  }
};

// GET /api/settings/dispatch-channels
export const getCustomDispatchChannels = async (_req: Request, res: Response) => {
  try {
    const settings = getCompanySettings();
    return res.json({
      channels: Array.isArray(settings.customDispatchChannels) ? settings.customDispatchChannels : []
    });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

// POST /api/settings/dispatch-channels
export const upsertCustomDispatchChannel = async (req: Request, res: Response) => {
  try {
    const channelName = String(req.body.channelName || req.body.name || req.body.id || '').trim();
    const singleDest = String(req.body.destination || '').trim();
    const extraDests = Array.isArray(req.body.destinations)
      ? req.body.destinations.map((d: any) => String(d || '').trim()).filter(Boolean)
      : [];
    const incomingDestinations = Array.from(new Set([...(singleDest ? [singleDest] : []), ...extraDests]));
    const updatedBy = String(req.body.updatedBy || 'Factory Floor').trim();

    if (channelName.length < 2) {
      return res.status(400).json({ error: 'Please enter a valid Sales Channel / Route name (at least 2 characters).' });
    }
    if (incomingDestinations.length === 0) {
      return res.status(400).json({ error: 'Please enter at least one Destination Facility / Warehouse.' });
    }

    const prev = getCompanySettings();
    const existingList = Array.isArray(prev.customDispatchChannels)
      ? prev.customDispatchChannels.map(c => ({ ...c, destinations: [...(c.destinations || [])] }))
      : [];

    const matchIdx = existingList.findIndex(
      c => c.id.toLowerCase() === channelName.toLowerCase() || c.name.toLowerCase() === channelName.toLowerCase()
    );

    let savedChannel;
    if (matchIdx >= 0) {
      const mergedDests = Array.from(new Set([...existingList[matchIdx].destinations, ...incomingDestinations]));
      existingList[matchIdx] = {
        ...existingList[matchIdx],
        destinations: mergedDests
      };
      savedChannel = existingList[matchIdx];
    } else {
      savedChannel = {
        id: channelName,
        name: channelName,
        destinations: incomingDestinations,
        createdAt: new Date().toISOString()
      };
      existingList.push(savedChannel);
    }

    const nextSettings = {
      ...prev,
      _id: 'company_profile_master',
      customDispatchChannels: existingList,
      updatedAt: new Date().toISOString(),
      updatedBy
    };

    memoryStore.companySettings = [nextSettings];
    saveStore('companySettings');

    memoryStore.activityLogs.unshift({
      _id: `log_${Date.now()}`,
      module: 'Production',
      action: 'custom_dispatch_channel_saved',
      title: `Custom Dispatch Saved: ${savedChannel.name}`,
      description: `Saved route "${savedChannel.name}" (${incomingDestinations.join(', ')}) for Stage 6 dispatch.`,
      entityId: savedChannel.id,
      userName: updatedBy,
      timestamp: new Date()
    });
    saveStore('activityLogs');

    return res.status(201).json({
      success: true,
      channel: savedChannel,
      channels: existingList
    });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

// DELETE /api/settings/dispatch-channels/:id
export const deleteCustomDispatchChannel = async (req: Request, res: Response) => {
  try {
    const targetId = decodeURIComponent(String(req.params.id || '')).trim().toLowerCase();
    const prev = getCompanySettings();
    const existingList = Array.isArray(prev.customDispatchChannels) ? prev.customDispatchChannels : [];
    const nextList = existingList.filter(c => c.id.toLowerCase() !== targetId);

    const nextSettings = {
      ...prev,
      _id: 'company_profile_master',
      customDispatchChannels: nextList,
      updatedAt: new Date().toISOString(),
      updatedBy: 'Factory Floor'
    };
    memoryStore.companySettings = [nextSettings];
    saveStore('companySettings');

    return res.json({ success: true, channels: nextList });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};
