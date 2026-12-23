import crypto from 'crypto';
import { Request, Response } from 'express';
import { memoryStore, ALL_SYSTEM_MODULES, saveStore } from '../services/storeService';
import { User } from '../models/User';
import { sendOtpEmail } from '../services/emailService';

interface OtpRecord {
  code: string;
  expiresAt: number;
  attempts: number;
  createdAt: number;
}

const otpStore = new Map<string, OtpRecord>();
const OTP_TTL_MS = 10 * 60 * 1000;
const DEV_FIXED_OTP = '1234';

const isProductionMode = () => String(process.env.NODE_ENV || '').toLowerCase() === 'production';

const maskEmailAddress = (email: string) => {
  const [local, domain] = String(email || '').split('@');
  if (!domain) return email;
  const visible = local.slice(0, Math.min(2, local.length));
  return `${visible}***@${domain}`;
};

const issueSessionForUser = (user: any, method: 'password' | 'otp') => {
  user.lastLogin = new Date();
  saveStore('users');

  memoryStore.activityLogs.unshift({
    _id: `log_${Date.now()}`,
    module: 'Auth',
    action: method === 'otp' ? 'otp_login' : 'login',
    title: 'User Logged In',
    description: `${user.name} (${user.email}) logged in via ${method === 'otp' ? 'OTP' : 'password'} with role [${user.role}].`,
    entityId: user._id,
    userName: user.name,
    timestamp: new Date()
  });
  saveStore('activityLogs');

  const safeUser = {
    _id: user._id,
    name: user.name,
    email: user.email,
    role: user.role,
    modules: user.modules,
    avatar: user.avatar,
    isActive: true,
    lastLogin: user.lastLogin
  };

  return {
    success: true,
    token: `koh_jwt_${user._id}_${Date.now()}`,
    user: safeUser
  };
};

export const getAuthMode = async (_req: Request, res: Response) => {
  return res.json({
    mode: isProductionMode() ? 'production' : 'development',
    devOtpHint: isProductionMode() ? undefined : DEV_FIXED_OTP
  });
};

export const requestLoginOtp = async (req: Request, res: Response) => {
  try {
    const { email, password, portal } = req.body;
    if (!email || !String(email).trim() || !password || !String(password)) {
      return res.status(400).json({ error: 'Email and password are required to request login OTP.' });
    }

    const cleanEmail = String(email).trim().toLowerCase();
    const user = memoryStore.users.find(u => u.email.toLowerCase() === cleanEmail);
    if (!user || user.password !== String(password)) {
      return res.status(401).json({ error: 'Invalid email or password.' });
    }
    if (user.isActive === false) {
      return res.status(403).json({ error: 'Account is suspended. Please contact Admin.' });
    }

    const prod = isProductionMode();
    const code = prod ? String(crypto.randomInt(100000, 1000000)) : DEV_FIXED_OTP;

    otpStore.set(cleanEmail, {
      code,
      expiresAt: Date.now() + OTP_TTL_MS,
      attempts: 0,
      createdAt: Date.now()
    });

    if (prod) {
      const appLabel = portal === 'factory' ? 'Factory Floor Station' : 'Admin Command Center';
      try {
        await sendOtpEmail({
          toEmail: user.email,
          userName: user.name,
          otpCode: code,
          appLabel
        });
      } catch (mailErr: any) {
        otpStore.delete(cleanEmail);
        return res.status(400).json({
          error: mailErr?.message || 'Failed to deliver OTP email via SMTP.'
        });
      }

      return res.json({
        success: true,
        mode: 'production',
        email: user.email,
        maskedEmail: maskEmailAddress(user.email),
        message: `Login OTP sent to ${maskEmailAddress(user.email)}.`,
        expiresInSeconds: Math.round(OTP_TTL_MS / 1000)
      });
    }

    return res.json({
      success: true,
      mode: 'development',
      email: user.email,
      maskedEmail: maskEmailAddress(user.email),
      message: `Dev Mode active: use OTP ${DEV_FIXED_OTP} to sign in.`,
      devOtp: DEV_FIXED_OTP,
      expiresInSeconds: Math.round(OTP_TTL_MS / 1000)
    });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

export const verifyLoginOtp = async (req: Request, res: Response) => {
  try {
    const { email, password, otp } = req.body;
    if (!email || !password || !otp) {
      return res.status(400).json({ error: 'Email, password, and OTP code are required.' });
    }

    const cleanEmail = String(email).trim().toLowerCase();
    const cleanOtp = String(otp).trim();
    const user = memoryStore.users.find(
      u => u.email.toLowerCase() === cleanEmail && u.password === String(password)
    );
    if (!user) {
      return res.status(401).json({ error: 'Invalid email or password.' });
    }
    if (user.isActive === false) {
      return res.status(403).json({ error: 'Account is suspended. Please contact Admin.' });
    }

    const prod = isProductionMode();
    const record = otpStore.get(cleanEmail);

    if (!prod) {
      if (cleanOtp !== DEV_FIXED_OTP && (!record || cleanOtp !== record.code)) {
        return res.status(401).json({ error: `Invalid OTP. In dev mode enter ${DEV_FIXED_OTP}.` });
      }
      otpStore.delete(cleanEmail);
      return res.json(issueSessionForUser(user, 'otp'));
    }

    if (!record) {
      return res.status(401).json({ error: 'No active OTP found. Please request a new OTP.' });
    }
    if (Date.now() > record.expiresAt) {
      otpStore.delete(cleanEmail);
      return res.status(401).json({ error: 'OTP has expired. Please request a new OTP.' });
    }
    if (record.attempts >= 5) {
      otpStore.delete(cleanEmail);
      return res.status(429).json({ error: 'Too many invalid attempts. Please request a new OTP.' });
    }
    if (cleanOtp !== record.code) {
      record.attempts += 1;
      return res.status(401).json({
        error: `Invalid OTP code. ${Math.max(0, 5 - record.attempts)} attempt(s) remaining.`
      });
    }

    otpStore.delete(cleanEmail);
    return res.json(issueSessionForUser(user, 'otp'));
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

export const login = async (req: Request, res: Response) => {
  try {
    const { email, password, otp } = req.body;

    if (!email || !password || !otp) {
      return res.status(400).json({ error: 'Email, password, and OTP are required to login.' });
    }

    return verifyLoginOtp(req, res);
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

export const getMe = async (req: Request, res: Response) => {
  try {
    const email = (req.query.email as string || '').trim().toLowerCase();
    const user = email
      ? memoryStore.users.find(u => u.email.toLowerCase() === email)
      : memoryStore.users[0];

    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    const safeUser = {
      _id: user._id,
      name: user.name,
      email: user.email,
      role: user.role,
      modules: user.modules || [],
      avatar: user.avatar,
      isActive: user.isActive !== false
    };

    return res.json(safeUser);
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

export const getAllUsers = async (req: Request, res: Response) => {
  try {
    const safeUsers = memoryStore.users.map(u => ({
      _id: u._id,
      name: u.name,
      email: u.email,
      role: u.role,
      modules: u.modules || [],
      avatar: u.avatar || '👤',
      isActive: u.isActive !== false,
      lastLogin: u.lastLogin
    }));
    return res.json(safeUsers);
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

export const createUser = async (req: Request, res: Response) => {
  try {
    const { name, email, password, role, modules, avatar } = req.body;

    if (!name || !email) {
      return res.status(400).json({ error: 'Name and email are required' });
    }

    const cleanEmail = email.trim().toLowerCase();
    const existing = memoryStore.users.find(u => u.email.toLowerCase() === cleanEmail);
    if (existing) {
      return res.status(409).json({ error: `User with email ${cleanEmail} already exists` });
    }

    const assignedRole = role || 'Factory Staff';
    const assignedPassword = (password && String(password).trim() !== '') ? String(password).trim() : 'password123';

    // Module assignment with intelligent role defaults
    let assignedModules: string[] = [];
    if (Array.isArray(modules)) {
      assignedModules = modules;
    } else if (assignedRole === 'Admin' || assignedRole === 'Founder' || assignedRole === 'Founder / Admin') {
      assignedModules = ALL_SYSTEM_MODULES;
    } else if (assignedRole.includes('Batch') || assignedRole.includes('Factory')) {
      assignedModules = ['factory', 'production', 'batches', 'inventory', 'dashboard'];
    } else if (assignedRole === 'Procurement Manager') {
      assignedModules = ['procurement', 'farmers', 'catalog', 'npd', 'dashboard'];
    } else if (assignedRole === 'Marketing Lead') {
      assignedModules = ['marketing', 'board', 'calendar', 'shoots', 'ads', 'statics', 'influencers', 'analytics', 'skus', 'dashboard'];
    } else if (assignedRole === 'Ops Head') {
      assignedModules = ['factory', 'production', 'batches', 'procurement', 'planning', 'catalog', 'inventory', 'attendance', 'dashboard'];
    } else {
      assignedModules = ['dashboard'];
    }

    const defaultAvatar =
      avatar ||
      (assignedRole === 'Admin' || assignedRole === 'Founder'
        ? '👑'
        : assignedRole === 'Batch Staff' || assignedRole === 'Factory Staff'
        ? '👨‍🏭'
        : assignedRole === 'Procurement Manager'
        ? '🌾'
        : assignedRole === 'Marketing Lead'
        ? '📈'
        : assignedRole === 'Ops Head'
        ? '⚙️'
        : '👤');

    const newUser = {
      _id: `usr_${Date.now()}`,
      name: name.trim(),
      email: cleanEmail,
      password: assignedPassword,
      role: assignedRole,
      modules: assignedModules,
      avatar: defaultAvatar,
      isActive: true,
      lastLogin: new Date()
    };

    memoryStore.users.push(newUser);
    saveStore('users');

    // Save to Mongo if connected
    try {
      if (User) {
        await User.create({
          name: newUser.name,
          email: newUser.email,
          password: newUser.password,
          role: newUser.role,
          modules: newUser.modules,
          avatar: newUser.avatar,
          isActive: true
        });
      }
    } catch (dbErr) {
      // Memory store already updated
    }

    // Add activity log
    memoryStore.activityLogs.unshift({
      _id: `log_${Date.now()}`,
      module: 'Users',
      action: 'create',
      title: 'New Team Member Assigned',
      description: `Created user ${newUser.name} (${newUser.email}) with role [${newUser.role}] and ${assignedModules.length} assigned modules.`,
      entityId: newUser._id,
      userName: req.body.adminName || 'Admin',
      timestamp: new Date()
    });
    saveStore('activityLogs');

    const safeUser = {
      _id: newUser._id,
      name: newUser.name,
      email: newUser.email,
      role: newUser.role,
      modules: newUser.modules,
      avatar: newUser.avatar,
      isActive: newUser.isActive,
      lastLogin: newUser.lastLogin
    };

    return res.status(201).json(safeUser);
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

export const updateUser = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { name, email, password, role, modules, isActive, avatar } = req.body;

    const user = memoryStore.users.find(u => u._id === id || u.email.toLowerCase() === id.toLowerCase());
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    if (name !== undefined) user.name = name.trim();
    if (email !== undefined) user.email = email.trim().toLowerCase();
    if (password !== undefined && String(password).trim() !== '') user.password = String(password).trim();
    if (role !== undefined) user.role = role;
    if (modules !== undefined && Array.isArray(modules)) user.modules = modules;
    if (isActive !== undefined) user.isActive = Boolean(isActive);
    if (avatar !== undefined) user.avatar = avatar;
    saveStore('users');

    // Update in Mongo if connected
    try {
      if (User) {
        await User.findOneAndUpdate(
          { email: user.email },
          {
            name: user.name,
            role: user.role,
            modules: user.modules,
            avatar: user.avatar,
            isActive: user.isActive,
            ...(password ? { password: user.password } : {})
          }
        );
      }
    } catch (dbErr) {
      // Memory store is already up to date
    }

    // Add activity log
    memoryStore.activityLogs.unshift({
      _id: `log_${Date.now()}`,
      module: 'Users',
      action: 'update',
      title: 'User Profile & Permissions Updated',
      description: `Updated permissions and profile for ${user.name} (${user.email}).`,
      entityId: user._id,
      userName: req.body.adminName || 'Admin',
      timestamp: new Date()
    });
    saveStore('activityLogs');

    const safeUser = {
      _id: user._id,
      name: user.name,
      email: user.email,
      role: user.role,
      modules: user.modules,
      avatar: user.avatar,
      isActive: user.isActive,
      lastLogin: user.lastLogin
    };

    return res.json(safeUser);
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

export const deleteUser = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const idx = memoryStore.users.findIndex(u => u._id === id || u.email.toLowerCase() === id.toLowerCase());
    if (idx === -1) {
      return res.status(404).json({ error: 'User not found' });
    }

    const userToDelete = memoryStore.users[idx];
    if (userToDelete.email.toLowerCase() === 'admin@koh.in') {
      return res.status(400).json({ error: 'Master Admin account cannot be deleted' });
    }

    const deleted = memoryStore.users.splice(idx, 1)[0];
    saveStore('users');

    // Delete in Mongo if connected
    try {
      if (User) {
        await User.deleteOne({ email: deleted.email });
      }
    } catch (dbErr) {
      // Memory store is already updated
    }

    // Log deletion
    memoryStore.activityLogs.unshift({
      _id: `log_${Date.now()}`,
      module: 'Users',
      action: 'delete',
      title: 'User Access Revoked',
      description: `Revoked access and removed user ${deleted.name} (${deleted.email}).`,
      entityId: deleted._id,
      userName: 'Admin',
      timestamp: new Date()
    });
    saveStore('activityLogs');

    return res.json({ success: true, message: `User ${deleted.email} removed` });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
};

