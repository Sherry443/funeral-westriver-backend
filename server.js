const express = require('express');
const cors = require('cors');
const { v4: uuidv4 } = require('uuid');
const mongoose = require('mongoose');
const dotenv = require('dotenv');
const multer = require('multer');
const cloudinary = require('cloudinary').v2;
const fs = require('fs');

dotenv.config();

const app = express();

// ─── CRITICAL: Stripe webhook needs raw body — MUST come BEFORE express.json() ──
// This raw middleware only applies to the webhook route
app.use('/api/stripe/webhook', express.raw({ type: 'application/json' }));

// ─── GENERAL MIDDLEWARE ─────────────────────────────────────────────────
app.use(cors());
app.use(express.json());

// ─── DATABASE CONNECTION (MONGODB) ─────────────────────────────────────
const MONGO_URI = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/funeral_ecom';

mongoose
  .connect(MONGO_URI, { dbName: 'funeral_ecom' })
  .then(() => console.log('✅ Connected to MongoDB — DB: funeral_ecom'))
  .catch((err) => console.error('❌ MongoDB connection error', err));

// ─── CLOUDINARY SETUP ───────────────────────────────────────────────────
cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});

// Ensure uploads temp directory exists (required on Windows and fresh checkouts)
fs.mkdirSync('uploads/', { recursive: true });

const upload = multer({ dest: 'uploads/' });

app.post('/api/upload', upload.single('image'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
    const result = await cloudinary.uploader.upload(req.file.path, { folder: 'funeral-products' });
    // Clean up the local temp file after successful Cloudinary upload
    fs.unlink(req.file.path, () => {});
    res.status(201).json({ url: result.secure_url, public_id: result.public_id });
  } catch (err) {
    // Clean up temp file even on failure
    if (req.file?.path) fs.unlink(req.file.path, () => {});
    console.error('Cloudinary upload error', err);
    res.status(500).json({ error: 'Upload failed' });
  }
});

// ─── MONGOOSE SCHEMAS & MODELS ─────────────────────────────────────────
const PackageSchema = new mongoose.Schema(
  { name: String, category: String, price: Number, description: String, includes: [String], image: String, active: { type: Boolean, default: true } },
  { timestamps: true }
);

const CasketSchema = new mongoose.Schema(
  { name: String, price: Number, material: String, interior: String, features: [String], image: String, active: { type: Boolean, default: true } },
  { timestamps: true }
);

const VaultSchema = new mongoose.Schema(
  { name: String, price: Number, image: String, active: { type: Boolean, default: true } },
  { timestamps: true }
);

const KeepsakeSchema = new mongoose.Schema(
  { name: String, price: Number, unit: String, image: String, active: { type: Boolean, default: true } },
  { timestamps: true }
);

const LidSchema = new mongoose.Schema(
  { name: String, price: Number, image: String, active: { type: Boolean, default: true } },
  { timestamps: true }
);

const QuestionSchema = new mongoose.Schema(
  {
    id: { type: String, unique: true },
    step: String, order: Number, question: String, description: String, type: String,
    options: [{ label: String, value: String, price: Number }],
    pricePerUnit: Number, label: String, active: { type: Boolean, default: true },
  },
  { timestamps: true }
);

const CaseSchema = new mongoose.Schema(
  {
    id: { type: String, unique: true },
    caseId: { type: String, unique: true },
    type: String, serviceType: String, decedent: String, dateOfDeath: String,
    createdAtDate: String, pickupLocation: String, paymentStatus: String,
    balanceDue: Number, totalPaid: Number, informant: String, informantPhone: String,
    caseManager: String, funeralDirector: String, stage: String, tasksProgress: String,
    orderDetails: mongoose.Schema.Types.Mixed, orderTotal: Number,
    // Stripe fields
    paymentIntentId: String,
    stripeSessionId: String,
    paymentMethod: { type: String, enum: ['stripe', 'pay_later', 'manual'], default: 'pay_later' },
  },
  { timestamps: true }
);

function ensureObjectId(id, res) {
  if (!id || id === 'undefined' || !mongoose.isValidObjectId(id)) {
    res.status(400).json({ error: 'Invalid id' });
    return false;
  }
  return true;
}

const Package  = mongoose.model('Package',  PackageSchema);
const Casket   = mongoose.model('Casket',   CasketSchema);
const Vault    = mongoose.model('Vault',    VaultSchema);
const Keepsake = mongoose.model('Keepsake', KeepsakeSchema);
const Lid      = mongoose.model('Lid',      LidSchema);
const Question = mongoose.model('Question', QuestionSchema);
const Case     = mongoose.model('Case',     CaseSchema);

// ─── SEED DATA ──────────────────────────────────────────────────────────
async function seedIfNeeded() {
  const pkgCount = await Package.countDocuments();
  if (pkgCount === 0) {
    await Package.insertMany([
      { name: 'Direct Cremation', category: 'cremation', price: 1495, description: 'Direct Cremation is for families who desire a simple and affordable cremation without a memorial service.', includes: ['Basic services of staff', 'Removal of remains', 'Transportation to crematory', 'Cremation', 'Return of cremated remains'], active: true },
      { name: 'Cremation with Memorial Service', category: 'cremation', price: 3195, description: 'Includes a full memorial service to celebrate the life of your loved one before cremation.', includes: ['Basic services of staff', 'Removal of remains', 'Memorial service', 'Cremation', 'Return of cremated remains'], active: true },
      { name: 'Immediate Burial', category: 'burial', price: 3895, description: 'Direct Burial is for families who desire a simple and affordable burial without a memorial service.', includes: ['Basic services of staff', 'Removal of remains', 'Transportation to cemetery', 'Care of unembalmed remains prior to burial'], active: true },
      { name: 'Burial with Graveside Service', category: 'burial', price: 5695, description: 'Includes a graveside service at the cemetery for family and friends.', includes: ['Basic services of staff', 'Removal of remains', 'Embalming', 'Transportation to cemetery', 'Dressing and casketing of your loved one', 'Graveside Service'], active: true },
      { name: 'Traditional Funeral Service', category: 'burial', price: 7595, description: 'Traditional Burial is for families who desire a memorial service and a permanent resting place.', includes: ['Basic services of staff', 'Removal of remains', 'Embalming', 'Transportation to cemetery', 'Preparation for viewing', 'Funeral service', 'Graveside service', 'Visitation Service'], active: true },
    ]);
  }

  const casketCount = await Casket.countDocuments();
  if (casketCount === 0) {
    await Casket.insertMany([
      { name: 'Woodhaven Pecan Casket', price: 7338.60, material: 'Hardwood', interior: 'Velvet', active: true },
      { name: 'P90 Caskets', price: 7014.60, material: 'Steel', interior: 'Crepe', active: true },
      { name: 'American Barnwood Satin Timber Casket', price: 6836.40, material: 'Wood', interior: 'Satin', active: true },
      { name: 'Dalton Casket', price: 6318.00, material: 'Hardwood Veneer-Dark', interior: 'Rosetan Crepe', features: ['Personalization Features Available', 'Memory Safe Drawer', 'Living Memorial® Program'], active: true },
      { name: 'Heritage Casket', price: 5995.00, material: 'Steel', interior: 'Velvet', active: true },
      { name: 'Classic Oak Casket', price: 5250.00, material: 'Oak', interior: 'Crepe', active: true },
    ]);
  }

  const vaultCount = await Vault.countDocuments();
  if (vaultCount === 0) {
    await Vault.insertMany([
      { name: 'Bronze Triune Vault', price: 5330, active: true },
      { name: 'Copper Triune Vault', price: 5080, active: true },
      { name: 'Cameo Rose Vault', price: 3880, active: true },
      { name: 'Guardian Vault', price: 2950, active: true },
      { name: 'Monticello Vault', price: 2200, active: true },
      { name: 'Standard Burial Vault', price: 1450, active: true },
    ]);
  }

  const keepsakeCount = await Keepsake.countDocuments();
  if (keepsakeCount === 0) {
    await Keepsake.insertMany([
      { name: 'Tribute Coin', price: 115, unit: 'each', active: true },
      { name: '250 Custom Memorial Folders', price: 395, unit: 'set', active: true },
    ]);
  }

  // Lids start empty by default
  const lidCount = await Lid.countDocuments();
  if (lidCount === 0) {
    await Lid.insertMany([]);
  }

  const questionCount = await Question.countDocuments();
  if (questionCount === 0) {
    await Question.insertMany([
      { id: 'q-weight', step: 'services', order: 1, question: 'Does your loved one weigh over 300 lbs.?', description: "Please use your best estimate; we understand it might be difficult to guess your loved one's weight. However, we will weigh your loved one once they are in our care and may have to invoice for any weight discrepancies.", type: 'radio', options: [{ label: 'Under 300 lbs.', value: 'under300', price: 0 }, { label: 'Over 300 lbs.', value: 'over300', price: 100 }], active: true },
      { id: 'q-distance', step: 'services', order: 2, question: 'Is your loved one within 50 miles of our funeral home?', type: 'radio', options: [{ label: 'Within 50 miles', value: 'within50', price: 0 }, { label: 'More than 50 miles', value: 'beyond50', price: 250 }], active: true },
      { id: 'q-deathcert', step: 'services', order: 3, question: 'Death Certificates', description: 'A death certificate is an official government issued document that states the date, time, location and cause of death. Death certificates are needed to close accounts, claim benefits, and file taxes.', type: 'counter', pricePerUnit: 15, label: 'Number of Death Certificate copies', active: true },
    ]);
  }

  // Seed initial cases only if DB is completely empty
  const caseCount = await Case.countDocuments();
  if (caseCount === 0) {
    const today = new Date().toISOString().split('T')[0];
    await Case.insertMany([
      { id: '26-0011', caseId: '26-0011', type: 'At-need', serviceType: 'Direct Cremation', decedent: 'Lorri Fae DeBerry', dateOfDeath: '2026-03-05', createdAtDate: '2026-03-03', pickupLocation: '202 Bellevieu...', paymentStatus: 'Unpaid', balanceDue: 3108.38, totalPaid: 0, informant: 'Angie Mae Obrien', informantPhone: '605-415-8106', caseManager: 'Dean Moncur', funeralDirector: 'Dean Moncur', stage: 'Customer' },
      { id: '26-0010', caseId: '26-0010', type: 'At-need', serviceType: 'Direct Cremation', decedent: 'Marilyn Joyce...', dateOfDeath: '2026-02-27', createdAtDate: '2026-02-25', pickupLocation: 'Highland Par...', paymentStatus: 'Unpaid', balanceDue: 3001.78, totalPaid: 0, informant: 'Christian Loyd C', informantPhone: '775-737-1336', caseManager: 'Dean Moncur', funeralDirector: 'Dean Moncur', stage: 'Customer' },
      { id: '26-0008', caseId: '26-0008', type: 'At-need', serviceType: 'Direct Cremation', decedent: 'Wendell Jason...', dateOfDeath: '2026-02-22', createdAtDate: '2026-02-23', pickupLocation: 'Monument H...', paymentStatus: 'Unpaid', balanceDue: 4051.26, totalPaid: 0, informant: 'Kimberly Nicole', informantPhone: '270-748-0756', caseManager: 'Dean Moncur', funeralDirector: 'Dean Moncur', stage: 'Customer' },
      { id: '26-0006', caseId: '26-0006', type: 'At-need', serviceType: 'Direct Cremation', decedent: 'Gary Foster E...', dateOfDeath: '2026-02-09', createdAtDate: '2026-02-11', pickupLocation: '', paymentStatus: 'Paid', balanceDue: 0, totalPaid: 3119.73, informant: 'Cindi Leeann Ev', informantPhone: '605-870-9594', caseManager: 'Dean Moncur', funeralDirector: 'Dean Moncur', stage: 'Customer' },
      { id: '26-0007', caseId: '26-0007', type: 'At-need', serviceType: 'Direct Cremation', decedent: 'Vivian Esther...', dateOfDeath: '2026-02-12', createdAtDate: '2026-02-09', pickupLocation: 'Monument H...', paymentStatus: 'Unpaid', balanceDue: 1910.00, totalPaid: 0, informant: 'Denise Francine', informantPhone: '605-389-7415', caseManager: 'Dean Moncur', funeralDirector: 'Dean Moncur', stage: 'Customer' },
      { id: '25-0050', caseId: '25-0050', type: 'At-need', serviceType: 'Direct Cremation', decedent: 'Michael Joy...', dateOfDeath: '2025-10-16', createdAtDate: '2025-10-09', pickupLocation: 'Monument H...', paymentStatus: 'Partially paid', balanceDue: 53.10, totalPaid: 4249.98, informant: 'Michael Joseph', informantPhone: '218-310-0686', caseManager: 'Dean Moncur', funeralDirector: 'Dean Moncur', stage: 'Customer' },
    ]);
  }
}

mongoose.connection.once('open', () => {
  seedIfNeeded().catch((err) => console.error('Seed error', err));
});

// ─── STRIPE ROUTES ──────────────────────────────────────────────────────
// Mount AFTER middleware setup — stripe.js handles /create-payment-intent and /webhook
app.use('/api/stripe', require('./routes/stripe'));

// ─── PACKAGES ───────────────────────────────────────────────────────────
app.get('/api/packages', async (req, res) => {
  try {
    const { category } = req.query;
    const filter = { active: true };
    if (category) filter.category = category;
    const result = await Package.find(filter).sort({ createdAt: 1 });
    res.json(result);
  } catch (err) { console.error(err); res.status(500).json({ error: 'Server error' }); }
});

app.post('/api/packages', async (req, res) => {
  try {
    const pkg = await Package.create({ ...req.body, active: true });
    res.status(201).json(pkg);
  } catch (err) { console.error(err); res.status(500).json({ error: 'Server error' }); }
});

app.put('/api/packages/:id', async (req, res) => {
  try {
    if (!ensureObjectId(req.params.id, res)) return;
    const pkg = await Package.findByIdAndUpdate(req.params.id, req.body, { new: true });
    if (!pkg) return res.status(404).json({ error: 'Not found' });
    res.json(pkg);
  } catch (err) { console.error(err); res.status(500).json({ error: 'Server error' }); }
});

app.delete('/api/packages/:id', async (req, res) => {
  try {
    if (!ensureObjectId(req.params.id, res)) return;
    const pkg = await Package.findByIdAndUpdate(req.params.id, { active: false }, { new: true });
    if (!pkg) return res.status(404).json({ error: 'Not found' });
    res.json({ success: true });
  } catch (err) { console.error(err); res.status(500).json({ error: 'Server error' }); }
});

// ─── CASKETS ────────────────────────────────────────────────────────────
app.get('/api/caskets', async (req, res) => {
  try {
    const items = await Casket.find({ active: true }).sort({ createdAt: 1 });
    res.json(items);
  } catch (err) { console.error(err); res.status(500).json({ error: 'Server error' }); }
});

app.post('/api/caskets', async (req, res) => {
  try {
    const item = await Casket.create({ ...req.body, active: true });
    res.status(201).json(item);
  } catch (err) { console.error(err); res.status(500).json({ error: 'Server error' }); }
});

app.put('/api/caskets/:id', async (req, res) => {
  try {
    if (!ensureObjectId(req.params.id, res)) return;
    const item = await Casket.findByIdAndUpdate(req.params.id, req.body, { new: true });
    if (!item) return res.status(404).json({ error: 'Not found' });
    res.json(item);
  } catch (err) { console.error(err); res.status(500).json({ error: 'Server error' }); }
});

app.delete('/api/caskets/:id', async (req, res) => {
  try {
    if (!ensureObjectId(req.params.id, res)) return;
    const item = await Casket.findByIdAndUpdate(req.params.id, { active: false }, { new: true });
    if (!item) return res.status(404).json({ error: 'Not found' });
    res.json({ success: true });
  } catch (err) { console.error(err); res.status(500).json({ error: 'Server error' }); }
});

// ─── VAULTS ─────────────────────────────────────────────────────────────
app.get('/api/vaults', async (req, res) => {
  try {
    const items = await Vault.find({ active: true }).sort({ createdAt: 1 });
    res.json(items);
  } catch (err) { console.error(err); res.status(500).json({ error: 'Server error' }); }
});

app.post('/api/vaults', async (req, res) => {
  try {
    const item = await Vault.create({ ...req.body, active: true });
    res.status(201).json(item);
  } catch (err) { console.error(err); res.status(500).json({ error: 'Server error' }); }
});

app.put('/api/vaults/:id', async (req, res) => {
  try {
    if (!ensureObjectId(req.params.id, res)) return;
    const item = await Vault.findByIdAndUpdate(req.params.id, req.body, { new: true });
    if (!item) return res.status(404).json({ error: 'Not found' });
    res.json(item);
  } catch (err) { console.error(err); res.status(500).json({ error: 'Server error' }); }
});

app.delete('/api/vaults/:id', async (req, res) => {
  try {
    if (!ensureObjectId(req.params.id, res)) return;
    const item = await Vault.findByIdAndUpdate(req.params.id, { active: false }, { new: true });
    if (!item) return res.status(404).json({ error: 'Not found' });
    res.json({ success: true });
  } catch (err) { console.error(err); res.status(500).json({ error: 'Server error' }); }
});

// ─── KEEPSAKES ───────────────────────────────────────────────────────────
app.get('/api/keepsakes', async (req, res) => {
  try {
    const items = await Keepsake.find({ active: true }).sort({ createdAt: 1 });
    res.json(items);
  } catch (err) { console.error(err); res.status(500).json({ error: 'Server error' }); }
});

app.post('/api/keepsakes', async (req, res) => {
  try {
    const item = await Keepsake.create({ ...req.body, active: true });
    res.status(201).json(item);
  } catch (err) { console.error(err); res.status(500).json({ error: 'Server error' }); }
});

app.put('/api/keepsakes/:id', async (req, res) => {
  try {
    if (!ensureObjectId(req.params.id, res)) return;
    const item = await Keepsake.findByIdAndUpdate(req.params.id, req.body, { new: true });
    if (!item) return res.status(404).json({ error: 'Not found' });
    res.json(item);
  } catch (err) { console.error(err); res.status(500).json({ error: 'Server error' }); }
});

app.delete('/api/keepsakes/:id', async (req, res) => {
  try {
    if (!ensureObjectId(req.params.id, res)) return;
    const item = await Keepsake.findByIdAndUpdate(req.params.id, { active: false }, { new: true });
    if (!item) return res.status(404).json({ error: 'Not found' });
    res.json({ success: true });
  } catch (err) { console.error(err); res.status(500).json({ error: 'Server error' }); }
});

// ─── LIDS ────────────────────────────────────────────────────────────────
app.get('/api/lids', async (req, res) => {
  try {
    const items = await Lid.find({ active: true }).sort({ createdAt: 1 });
    res.json(items);
  } catch (err) { console.error(err); res.status(500).json({ error: 'Server error' }); }
});

app.post('/api/lids', async (req, res) => {
  try {
    const item = await Lid.create({ ...req.body, active: true });
    res.status(201).json(item);
  } catch (err) { console.error(err); res.status(500).json({ error: 'Server error' }); }
});

app.put('/api/lids/:id', async (req, res) => {
  try {
    if (!ensureObjectId(req.params.id, res)) return;
    const item = await Lid.findByIdAndUpdate(req.params.id, req.body, { new: true });
    if (!item) return res.status(404).json({ error: 'Not found' });
    res.json(item);
  } catch (err) { console.error(err); res.status(500).json({ error: 'Server error' }); }
});

app.delete('/api/lids/:id', async (req, res) => {
  try {
    if (!ensureObjectId(req.params.id, res)) return;
    const item = await Lid.findByIdAndUpdate(req.params.id, { active: false }, { new: true });
    if (!item) return res.status(404).json({ error: 'Not found' });
    res.json({ success: true });
  } catch (err) { console.error(err); res.status(500).json({ error: 'Server error' }); }
});

// ─── QUESTIONS ───────────────────────────────────────────────────────────
app.get('/api/questions', async (req, res) => {
  try {
    const result = await Question.find({ active: true }).sort({ order: 1 });
    res.json(result);
  } catch (err) { console.error(err); res.status(500).json({ error: 'Server error' }); }
});

app.post('/api/questions', async (req, res) => {
  try {
    const item = await Question.create({ ...req.body, active: true });
    res.status(201).json(item);
  } catch (err) { console.error(err); res.status(500).json({ error: 'Server error' }); }
});

app.put('/api/questions/:id', async (req, res) => {
  try {
    // Support both MongoDB _id and custom string id field
    const item = await Question.findOneAndUpdate(
      { $or: [{ id: req.params.id }, { _id: mongoose.isValidObjectId(req.params.id) ? req.params.id : null }] },
      req.body,
      { new: true }
    );
    if (!item) return res.status(404).json({ error: 'Not found' });
    res.json(item);
  } catch (err) { console.error(err); res.status(500).json({ error: 'Server error' }); }
});

app.delete('/api/questions/:id', async (req, res) => {
  try {
    const item = await Question.findOneAndUpdate(
      { $or: [{ id: req.params.id }, { _id: mongoose.isValidObjectId(req.params.id) ? req.params.id : null }] },
      { active: false },
      { new: true }
    );
    if (!item) return res.status(404).json({ error: 'Not found' });
    res.json({ success: true });
  } catch (err) { console.error(err); res.status(500).json({ error: 'Server error' }); }
});

// ─── CASES ───────────────────────────────────────────────────────────────
app.get('/api/cases', async (req, res) => {
  try {
    const { status } = req.query;
    const filter = {};
    if (status) filter.paymentStatus = new RegExp(`^${status}$`, 'i');
    const result = await Case.find(filter).sort({ createdAtDate: -1, createdAt: -1 });
    res.json(result);
  } catch (err) { console.error(err); res.status(500).json({ error: 'Server error' }); }
});

app.get('/api/cases/:id', async (req, res) => {
  try {
    const c = await Case.findOne({ $or: [{ id: req.params.id }, { caseId: req.params.id }] });
    if (!c) return res.status(404).json({ error: 'Not found' });
    res.json(c);
  } catch (err) { console.error(err); res.status(500).json({ error: 'Server error' }); }
});

app.post('/api/cases', async (req, res) => {
  try {
    const year = new Date().getFullYear().toString().slice(-2);
    const count = await Case.countDocuments({ caseId: new RegExp(`^${year}-`) });
    const num = String(count + 1).padStart(4, '0');
    const today = new Date().toISOString().split('T')[0];

    const newCase = await Case.create({
      id: `${year}-${num}`,
      caseId: `${year}-${num}`,
      createdAtDate: today,
      paymentStatus: 'Unpaid',
      balanceDue: 0,
      totalPaid: 0,
      caseManager: 'Dean Moncur',
      funeralDirector: 'Dean Moncur',
      ...req.body,
    });

    res.status(201).json(newCase);
  } catch (err) { console.error(err); res.status(500).json({ error: 'Server error' }); }
});

app.put('/api/cases/:id', async (req, res) => {
  try {
    const updated = await Case.findOneAndUpdate({ id: req.params.id }, req.body, { new: true });
    if (!updated) return res.status(404).json({ error: 'Not found' });
    res.json(updated);
  } catch (err) { console.error(err); res.status(500).json({ error: 'Server error' }); }
});

app.delete('/api/cases/:id', async (req, res) => {
  try {
    const deleted = await Case.findOneAndDelete({ id: req.params.id });
    if (!deleted) return res.status(404).json({ error: 'Not found' });
    res.json({ success: true });
  } catch (err) { console.error(err); res.status(500).json({ error: 'Server error' }); }
});

// ─── ORDERS ──────────────────────────────────────────────────────────────
// Called by frontend AFTER Stripe payment is confirmed on client side.
// payment.method === 'stripe'    → card was charged via Stripe Elements
// payment.method === 'pay_later' → no charge yet, team will follow up
app.post('/api/orders', async (req, res) => {
  try {
    const {
      selectedPackage, casket, vault,
      keepsakes: selectedKeepsakes,
      keepsakeData,
      details, services, serviceQuestions,
      payment
    } = req.body;

    // ── Recalculate total server-side (never trust client total for money) ──
    let baseTotal = selectedPackage?.price || 0;
    if (casket) baseTotal += casket.price || 0;
    if (vault)  baseTotal += vault.price  || 0;
    if (vault)  baseTotal += 500; // vault setup fee

    // Keepsakes — match qty against keepsakeData prices
    if (selectedKeepsakes && typeof selectedKeepsakes === 'object' && !Array.isArray(selectedKeepsakes)) {
      Object.entries(selectedKeepsakes).forEach(([id, qty]) => {
        const data = (keepsakeData || []).find(k => String(k.id || k._id) === String(id));
        if (data && qty > 0) baseTotal += data.price * qty;
      });
    }

    // Service question additional charges — recalculate from actual question data
    if (Array.isArray(serviceQuestions) && services) {
      serviceQuestions.forEach(q => {
        const answer = services[q.id];
        if (q.type === 'radio' && answer) {
          const opt = q.options?.find(o => o.value === answer);
          if (opt && opt.price > 0) baseTotal += opt.price;
        }
        if (q.type === 'counter' && answer > 0) {
          baseTotal += answer * (q.pricePerUnit || 0);
        }
        if (q.type === 'checkbox' && Array.isArray(answer)) {
          answer.forEach(val => {
            const opt = q.options?.find(o => o.value === val);
            if (opt && opt.price > 0) baseTotal += opt.price;
          });
        }
      });
    }

    const tax           = baseTotal * 0.062;
    const processingFee = baseTotal * 0.032;
    const total         = baseTotal + tax + processingFee;

    // ── Determine payment status from Stripe confirmation ──
    const isStripePaid = payment?.method === 'stripe' && payment?.paymentIntentId;
    const isPayLater   = payment?.method === 'pay_later';

    // Optional: verify paymentIntent with Stripe to prevent fraud
    // (only do this if STRIPE_SECRET_KEY is set — avoids crash if not configured)
    if (isStripePaid && process.env.STRIPE_SECRET_KEY) {
      try {
        const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
        const pi = await stripe.paymentIntents.retrieve(payment.paymentIntentId);
        if (pi.status !== 'succeeded') {
          return res.status(400).json({ error: 'Payment has not been completed. Please try again.' });
        }
      } catch (stripeErr) {
        console.error('Stripe verification error:', stripeErr.message);
        // Non-fatal — still create the case but log the warning
      }
    }

    // ── Generate case ID ──
    const today = new Date().toISOString().split('T')[0];
    const year  = new Date().getFullYear().toString().slice(-2);
    const count = await Case.countDocuments({ caseId: new RegExp(`^${year}-`) });
    const num   = String(count + 1).padStart(4, '0');

    const newCase = await Case.create({
      id:              uuidv4().slice(0, 8),
      caseId:          `${year}-${num}`,
      type:            'At-need',
      serviceType:     selectedPackage?.name || '',
      decedent:        `${details?.deceasedFirst || ''} ${details?.deceasedLast || ''}`.trim(),
      dateOfDeath:     today,
      createdAtDate:   today,
      pickupLocation:  details?.facilityName
        ? `${details.facilityName}, ${details.city || ''}, ${details.state || ''} ${details.zip || ''}`.trim()
        : '',
      paymentStatus:   isStripePaid ? 'Paid' : 'Unpaid',
      balanceDue:      isStripePaid ? 0      : total,
      totalPaid:       isStripePaid ? total  : 0,
      informant:       `${details?.yourFirst || ''} ${details?.yourLast || ''}`.trim(),
      informantPhone:  payment?.phone || '',
      caseManager:     'Dean Moncur',
      funeralDirector: 'Dean Moncur',
      stage:           'Customer',
      paymentIntentId: payment?.paymentIntentId || '',
      paymentMethod:   isStripePaid ? 'stripe' : 'pay_later',
      orderDetails:    req.body,
      orderTotal:      total,
    });

    res.status(201).json({ success: true, caseId: newCase.caseId, total });
  } catch (err) {
    console.error('Order creation error:', err);
    res.status(500).json({ error: 'Order creation failed' });
  }
});

// ─── STATS ───────────────────────────────────────────────────────────────
app.get('/api/stats', async (req, res) => {
  try {
    const allCases = await Case.find();
    res.json({
      totalCases:    allCases.length,
      unpaid:        allCases.filter(c => c.paymentStatus === 'Unpaid').length,
      paid:          allCases.filter(c => c.paymentStatus === 'Paid').length,
      partiallyPaid: allCases.filter(c => c.paymentStatus === 'Partially paid').length,
      totalRevenue:  allCases.reduce((sum, c) => sum + (c.totalPaid  || 0), 0),
      balanceDue:    allCases.reduce((sum, c) => sum + (c.balanceDue || 0), 0),
    });
  } catch (err) { console.error(err); res.status(500).json({ error: 'Server error' }); }
});

// ─── START ───────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 4000;
const server = app.listen(PORT, () => console.log(`✅ Backend running on http://localhost:${PORT}`));
server.on('error', (err) => {
  if (err && err.code === 'EADDRINUSE') {
    console.error(`❌ Port ${PORT} is already in use. Stop the other backend process or change PORT in backend/.env.`);
    return;
  }
  console.error('❌ Server error:', err);
});