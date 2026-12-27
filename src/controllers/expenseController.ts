import { Request, Response } from 'express';
import { memoryStore, IStoreExpense, IExpenseAttachment, saveStore } from '../services/storeService';

const normalizeAttachments = (attachments: any, billImageKey?: string, billFileName?: string, billMimeType?: string): IExpenseAttachment[] => {
  const list: IExpenseAttachment[] = [];

  if (Array.isArray(attachments)) {
    attachments.forEach((item: any) => {
      if (!item || !item.url) return;
      const url = String(item.url).trim();
      if (!url) return;
      const mime = String(item.mimeType || item.mimetype || '').toLowerCase();
      const name = String(item.fileName || item.originalName || url.split('/').pop() || 'receipt');
      const kind: 'image' | 'pdf' =
        item.kind === 'pdf' || mime === 'application/pdf' || name.toLowerCase().endsWith('.pdf')
          ? 'pdf'
          : 'image';
      list.push({ url, fileName: name, mimeType: mime || (kind === 'pdf' ? 'application/pdf' : 'image/jpeg'), kind });
    });
  }

  if (list.length === 0 && billImageKey && String(billImageKey).trim()) {
    const url = String(billImageKey).trim();
    const mime = String(billMimeType || '').toLowerCase();
    const name = String(billFileName || url.split('/').pop() || 'receipt');
    const kind: 'image' | 'pdf' =
      mime === 'application/pdf' || name.toLowerCase().endsWith('.pdf') ? 'pdf' : 'image';
    list.push({ url, fileName: name, mimeType: mime || (kind === 'pdf' ? 'application/pdf' : 'image/jpeg'), kind });
  }

  return list;
};

// GET /api/expenses
export const getExpenses = async (req: Request, res: Response) => {
  try {
    const { status, category } = req.query;
    let list = [...memoryStore.expenses];

    if (status && typeof status === 'string') {
      list = list.filter(e => e.status.toLowerCase() === status.toLowerCase());
    }

    if (category && typeof category === 'string') {
      list = list.filter(e => e.category.toLowerCase() === category.toLowerCase());
    }

    list.sort((a, b) => (b.date || '').localeCompare(a.date || ''));

    const pendingCount = list.filter(e => e.status === 'pending').length;
    const currentMonth = new Date().toISOString().slice(0, 7);
    const approvedThisMonth = list
      .filter(e => e.status === 'approved' && e.date?.startsWith(currentMonth))
      .reduce((sum, e) => sum + (e.amount || 0), 0);

    res.json({
      success: true,
      data: list,
      meta: {
        pendingCount,
        approvedThisMonth,
        count: list.length
      }
    });
  } catch (err: any) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// POST /api/expenses
export const createExpense = async (req: Request, res: Response) => {
  try {
    const {
      person,
      submittedBy,
      date,
      category,
      amount,
      description,
      billImageKey,
      billFileName,
      billMimeType,
      attachments
    } = req.body;

    if (!person || !String(person).trim()) {
      return res.status(400).json({ success: false, error: 'Claimant person is required.' });
    }
    const numericAmount = Number(amount);
    if (!numericAmount || numericAmount <= 0) {
      return res.status(400).json({ success: false, error: 'A positive expense amount is required.' });
    }
    const cleanDescription = String(description || '').trim();
    if (!cleanDescription) {
      return res.status(400).json({ success: false, error: 'Description / Purpose is required.' });
    }

    const normalizedFiles = normalizeAttachments(attachments, billImageKey, billFileName, billMimeType);
    if (normalizedFiles.length === 0) {
      return res.status(400).json({ success: false, error: 'Bill / Receipt file (image or PDF) is required.' });
    }

    const primaryImage = normalizedFiles.find(f => f.kind === 'image') || normalizedFiles[0];

    const newExpense: IStoreExpense = {
      _id: 'exp_' + Date.now(),
      voucherNo: 'VCH-' + new Date().getFullYear() + '-' + Date.now().toString().slice(-4),
      person: String(person).trim(),
      submittedBy: submittedBy || String(person).trim(),
      date: date || new Date().toISOString().split('T')[0],
      category: category || 'Miscellaneous',
      amount: numericAmount,
      description: cleanDescription,
      status: 'pending',
      reimbursementStatus: 'pending',
      billImageKey: primaryImage.url,
      billFileName: primaryImage.fileName,
      billMimeType: primaryImage.mimeType,
      attachments: normalizedFiles,
      createdAt: new Date()
    };

    memoryStore.expenses.unshift(newExpense);
    saveStore('expenses');
    res.status(201).json({ success: true, data: newExpense });
  } catch (err: any) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// PATCH /api/expenses/:id
export const updateExpense = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const {
      person,
      date,
      category,
      amount,
      description,
      status,
      reimbursementStatus,
      billImageKey,
      billFileName,
      billMimeType,
      attachments
    } = req.body;

    const expense = memoryStore.expenses.find(e => e._id === id);
    if (!expense) {
      return res.status(404).json({ success: false, error: 'Expense claim not found.' });
    }

    if (person !== undefined) {
      if (!String(person).trim()) {
        return res.status(400).json({ success: false, error: 'Claimant person cannot be empty.' });
      }
      expense.person = String(person).trim();
    }
    if (date !== undefined) expense.date = String(date);
    if (category !== undefined) expense.category = category;
    if (amount !== undefined) {
      const numericAmount = Number(amount);
      if (!numericAmount || numericAmount <= 0) {
        return res.status(400).json({ success: false, error: 'Expense amount must be greater than 0.' });
      }
      expense.amount = numericAmount;
    }
    if (description !== undefined) {
      const cleanDescription = String(description).trim();
      if (!cleanDescription) {
        return res.status(400).json({ success: false, error: 'Description / Purpose is required.' });
      }
      expense.description = cleanDescription;
    }
    if (attachments !== undefined || billImageKey !== undefined) {
      const normalizedFiles = normalizeAttachments(attachments, billImageKey, billFileName, billMimeType);
      if (normalizedFiles.length === 0) {
        return res.status(400).json({ success: false, error: 'Bill / Receipt file (image or PDF) is required.' });
      }
      const primaryImage = normalizedFiles.find(f => f.kind === 'image') || normalizedFiles[0];
      expense.attachments = normalizedFiles;
      expense.billImageKey = primaryImage.url;
      expense.billFileName = primaryImage.fileName;
      expense.billMimeType = primaryImage.mimeType;
    }

    if (status) expense.status = status;
    if (reimbursementStatus) expense.reimbursementStatus = reimbursementStatus;
    expense.updatedAt = new Date().toISOString();

    saveStore('expenses');
    res.json({ success: true, data: expense });
  } catch (err: any) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// DELETE /api/expenses/:id
export const deleteExpense = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const idx = memoryStore.expenses.findIndex(e => e._id === id);
    if (idx === -1) {
      return res.status(404).json({ success: false, message: 'Expense claim not found' });
    }

    memoryStore.expenses.splice(idx, 1);
    saveStore('expenses');
    res.json({ success: true, message: 'Expense claim removed' });
  } catch (err: any) {
    res.status(500).json({ success: false, message: err.message });
  }
};
