const express = require('express');
const cors = require('cors');
const { v4: uuidv4 } = require('uuid');
const mongoose = require('mongoose');
const dotenv = require('dotenv');
const multer = require('multer');
const cloudinary = require('cloudinary').v2;

dotenv.config();

const app = express();

// ─── CUSTOM ERROR CLASSES ────────────────────────────────────────────────
class AppError extends Error {
  constructor(message, statusCode, code = null) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
    this.isOperational = true;
  }
}

class ValidationError extends AppError {
  constructor(message, field = null) {
    super(message, 400, 'VALIDATION_ERROR');
    this.field = field;
  }
}

class NotFoundError extends AppError {
  constructor(resource = 'Resource') {
    super(`${resource} not found`, 404, 'NOT_FOUND');
    this.resource = resource;
  }
}

class PaymentError extends AppError {
  constructor(message) {
    super(message, 402, 'PAYMENT_ERROR');
  }
}

// ─── ERROR RESPONSE HELPER ───────────────────────────────────────────────
function errorResponse(res, error) {
  const isDev = process.env.NODE_ENV === 'development';

  // Operational errors (our own AppError subclasses)
  if (error.isOperational) {
    return res.status(error.statusCode).json({
      success: false,
      error: {
        code:    error.code || 'APP_ERROR',
        message: error.message,
        ...(error.field    && { field: error.field }),
        ...(error.resource && { resource: error.resource }),
      },
    });
  }

  // Mongoose duplicate key
  if (error.code === 11000) {
    const field = Object.keys(error.keyValue || {})[0] || 'field';
    return res.status(409).json({
      success: false,
      error: {
        code:    'DUPLICATE_KEY',
        message: `A record with this ${field} already exists.`,
        field,
      },
    });
  }

  // Mongoose validation error
  if (error.name === 'ValidationError') {
    const fields = Object.keys(error.errors);
    const messages = fields.map(f => error.errors[f].message);
    return res.status(400).json({
      success: false,
      error: {
        code:    'VALIDATION_ERROR',
        message: `Invalid data: ${messages.join('; ')}`,
        fields,
      },
    });
  }

  // Mongoose cast error (bad ObjectId etc.)
  if (error.name === 'CastError') {
    return res.status(400).json({
      success: false,
      error: {
        code:    'INVALID_ID',
        message: `Invalid value for field "${error.path}": "${error.value}".`,
      },
    });
  }

  // JWT / auth errors (future-proof)
  if (error.name === 'JsonWebTokenError') {
    return res.status(401).json({
      success: false,
      error: { code: 'INVALID_TOKEN', message: 'Authentication token is invalid.' },
    });
  }
  if (error.name === 'TokenExpiredError') {
    return res.status(401).json({
      success: false,
      error: { code: 'TOKEN_EXPIRED', message: 'Authentication token has expired. Please log in again.' },
    });
  }

  // Multer errors
  if (error.name === 'MulterError') {
    const msgs = {
      LIMIT_FILE_SIZE:  'Uploaded file exceeds the maximum allowed size.',
      LIMIT_FILE_COUNT: 'Too many files uploaded at once.',
      LIMIT_FIELD_KEY:  'File field name is too long.',
      LIMIT_UNEXPECTED_FILE: 'Unexpected file field in upload request.',
    };
    return res.status(400).json({
      success: false,
      error: {
        code:    'UPLOAD_ERROR',
        message: msgs[error.code] || `File upload error: ${error.message}`,
      },
    });
  }

  // Unknown / unhandled errors
  console.error('❌ Unhandled error:', error);
  return res.status(500).json({
    success: false,
    error: {
      code:    'INTERNAL_SERVER_ERROR',
      message: 'An unexpected error occurred. Please try again later.',
      ...(isDev && { detail: error.message, stack: error.stack }),
    },
  });
}

// ─── VALIDATION HELPERS ──────────────────────────────────────────────────
function ensureObjectId(id, res) {
  if (!id || id === 'undefined') {
    res.status(400).json({
      success: false,
      error: { code: 'MISSING_ID', message: 'A valid record ID is required.' },
    });
    return false;
  }
  if (!mongoose.isValidObjectId(id)) {
    res.status(400).json({
      success: false,
      error: { code: 'INVALID_ID', message: `"${id}" is not a valid record ID.` },
    });
    return false;
  }
  return true;
}

function requireFields(body, fields) {
  const missing = fields.filter(f => body[f] === undefined || body[f] === null || body[f] === '');
  if (missing.length > 0) {
    throw new ValidationError(
      `Missing required field${missing.length > 1 ? 's' : ''}: ${missing.join(', ')}.`,
      missing[0]
    );
  }
}

// ─── CRITICAL: Stripe webhook needs raw body — MUST come BEFORE express.json() ──
app.use('/api/stripe/webhook', express.raw({ type: 'application/json' }));

// ─── GENERAL MIDDLEWARE ─────────────────────────────────────────────────
app.use(cors());
app.use(express.json());

// ─── REQUEST LOGGER (dev only) ───────────────────────────────────────────
if (process.env.NODE_ENV === 'development') {
  app.use((req, _res, next) => {
    console.log(`→ ${req.method} ${req.path}`);
    next();
  });
}

// ─── DATABASE CONNECTION ─────────────────────────────────────────────────
const MONGO_URI = process.env.MONGODB_URI;
if (!MONGO_URI) {
  console.error('❌ MONGODB_URI is not set in environment variables. Exiting.');
  process.exit(1);
}

mongoose
  .connect(MONGO_URI)
  .then(() => console.log('✅ Connected to MongoDB'))
  .catch((err) => {
    console.error('❌ MongoDB connection failed:', err.message);
    process.exit(1);
  });

mongoose.connection.on('disconnected', () =>
  console.warn('⚠️  MongoDB disconnected. Attempting to reconnect...')
);
mongoose.connection.on('reconnected', () =>
  console.log('✅ MongoDB reconnected.')
);

// ─── CLOUDINARY SETUP ───────────────────────────────────────────────────
const { CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET } = process.env;
if (!CLOUDINARY_CLOUD_NAME || !CLOUDINARY_API_KEY || !CLOUDINARY_API_SECRET) {
  console.warn('⚠️  Cloudinary credentials are missing. Image uploads will not work.');
}

cloudinary.config({
  cloud_name: CLOUDINARY_CLOUD_NAME,
  api_key:    CLOUDINARY_API_KEY,
  api_secret: CLOUDINARY_API_SECRET,
});

const upload = multer({
  dest: 'uploads/',
  limits: { fileSize: 10 * 1024 * 1024 }, // 10 MB
  fileFilter: (_req, file, cb) => {
    if (!file.mimetype.startsWith('image/')) {
      return cb(new ValidationError('Only image files are allowed. Please upload a JPEG, PNG, or WebP file.'));
    }
    cb(null, true);
  },
});

app.post('/api/upload', upload.single('image'), async (req, res) => {
  try {
    if (!req.file) throw new ValidationError('No file was provided. Please attach an image to upload.');

    if (!CLOUDINARY_CLOUD_NAME) {
      throw new AppError('Image upload service is not configured. Contact support.', 503, 'SERVICE_UNAVAILABLE');
    }

    const result = await cloudinary.uploader.upload(req.file.path, { folder: 'funeral-products' });
    res.status(201).json({ success: true, url: result.secure_url, public_id: result.public_id });
  } catch (err) {
    if (err.http_code) {
      // Cloudinary-specific error
      return res.status(502).json({
        success: false,
        error: {
          code:    'CLOUDINARY_ERROR',
          message: `Image upload failed: ${err.message || 'Unknown Cloudinary error.'}`,
        },
      });
    }
    errorResponse(res, err);
  }
});

// ─── MONGOOSE SCHEMAS & MODELS ─────────────────────────────────────────
const PackageSchema = new mongoose.Schema(
  { name: { type: String, required: [true, 'Package name is required.'] }, category: String, price: { type: Number, min: [0, 'Price cannot be negative.'] }, description: String, includes: [String], image: String, active: { type: Boolean, default: true } },
  { timestamps: true }
);

const CasketSchema = new mongoose.Schema(
  { name: { type: String, required: [true, 'Casket name is required.'] }, price: { type: Number, min: [0, 'Price cannot be negative.'] }, material: String, interior: String, features: [String], image: String, active: { type: Boolean, default: true } },
  { timestamps: true }
);

const VaultSchema = new mongoose.Schema(
  { name: { type: String, required: [true, 'Vault name is required.'] }, price: { type: Number, min: [0, 'Price cannot be negative.'] }, image: String, active: { type: Boolean, default: true } },
  { timestamps: true }
);

const KeepsakeSchema = new mongoose.Schema(
  { name: { type: String, required: [true, 'Keepsake name is required.'] }, price: { type: Number, min: [0, 'Price cannot be negative.'] }, unit: String, image: String, active: { type: Boolean, default: true } },
  { timestamps: true }
);

const LidSchema = new mongoose.Schema(
  { name: { type: String, required: [true, 'Lid name is required.'] }, price: { type: Number, min: [0, 'Price cannot be negative.'] }, image: String, active: { type: Boolean, default: true } },
  { timestamps: true }
);

const QuestionSchema = new mongoose.Schema(
  {
    id: { type: String, unique: true },
    step: String, order: Number,
    question: { type: String, required: [true, 'Question text is required.'] },
    description: String,
    type: { type: String, enum: { values: ['radio', 'counter', 'checkbox'], message: 'Question type must be radio, counter, or checkbox.' } },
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
    paymentIntentId: String,
    stripeSessionId: String,
    paymentMethod: { type: String, enum: ['stripe', 'pay_later', 'manual'], default: 'pay_later' },
  },
  { timestamps: true }
);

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
    console.log('🌱 Seeded packages');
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
    console.log('🌱 Seeded caskets');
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
    console.log('🌱 Seeded vaults');
  }

  const keepsakeCount = await Keepsake.countDocuments();
  if (keepsakeCount === 0) {
    await Keepsake.insertMany([
      { name: 'Tribute Coin', price: 115, unit: 'each', active: true },
      { name: '250 Custom Memorial Folders', price: 395, unit: 'set', active: true },
    ]);
    console.log('🌱 Seeded keepsakes');
  }

  const questionCount = await Question.countDocuments();
  if (questionCount === 0) {
    await Question.insertMany([
      { id: 'q-weight', step: 'services', order: 1, question: 'Does your loved one weigh over 300 lbs.?', description: "Please use your best estimate; we understand it might be difficult to guess your loved one's weight. However, we will weigh your loved one once they are in our care and may have to invoice for any weight discrepancies.", type: 'radio', options: [{ label: 'Under 300 lbs.', value: 'under300', price: 0 }, { label: 'Over 300 lbs.', value: 'over300', price: 100 }], active: true },
      { id: 'q-distance', step: 'services', order: 2, question: 'Is your loved one within 50 miles of our funeral home?', type: 'radio', options: [{ label: 'Within 50 miles', value: 'within50', price: 0 }, { label: 'More than 50 miles', value: 'beyond50', price: 250 }], active: true },
      { id: 'q-deathcert', step: 'services', order: 3, question: 'Death Certificates', description: 'A death certificate is an official government issued document that states the date, time, location and cause of death. Death certificates are needed to close accounts, claim benefits, and file taxes.', type: 'counter', pricePerUnit: 15, label: 'Number of Death Certificate copies', active: true },
    ]);
    console.log('🌱 Seeded questions');
  }

  const caseCount = await Case.countDocuments();
  if (caseCount === 0) {
    await Case.insertMany([
      { id: '26-0011', caseId: '26-0011', type: 'At-need', serviceType: 'Direct Cremation', decedent: 'Lorri Fae DeBerry', dateOfDeath: '2026-03-05', createdAtDate: '2026-03-03', pickupLocation: '202 Bellevieu...', paymentStatus: 'Unpaid', balanceDue: 3108.38, totalPaid: 0, informant: 'Angie Mae Obrien', informantPhone: '605-415-8106', caseManager: 'Dean Moncur', funeralDirector: 'Dean Moncur', stage: 'Customer' },
      { id: '26-0010', caseId: '26-0010', type: 'At-need', serviceType: 'Direct Cremation', decedent: 'Marilyn Joyce...', dateOfDeath: '2026-02-27', createdAtDate: '2026-02-25', pickupLocation: 'Highland Par...', paymentStatus: 'Unpaid', balanceDue: 3001.78, totalPaid: 0, informant: 'Christian Loyd C', informantPhone: '775-737-1336', caseManager: 'Dean Moncur', funeralDirector: 'Dean Moncur', stage: 'Customer' },
      { id: '26-0008', caseId: '26-0008', type: 'At-need', serviceType: 'Direct Cremation', decedent: 'Wendell Jason...', dateOfDeath: '2026-02-22', createdAtDate: '2026-02-23', pickupLocation: 'Monument H...', paymentStatus: 'Unpaid', balanceDue: 4051.26, totalPaid: 0, informant: 'Kimberly Nicole', informantPhone: '270-748-0756', caseManager: 'Dean Moncur', funeralDirector: 'Dean Moncur', stage: 'Customer' },
      { id: '26-0006', caseId: '26-0006', type: 'At-need', serviceType: 'Direct Cremation', decedent: 'Gary Foster E...', dateOfDeath: '2026-02-09', createdAtDate: '2026-02-11', pickupLocation: '', paymentStatus: 'Paid', balanceDue: 0, totalPaid: 3119.73, informant: 'Cindi Leeann Ev', informantPhone: '605-870-9594', caseManager: 'Dean Moncur', funeralDirector: 'Dean Moncur', stage: 'Customer' },
      { id: '26-0007', caseId: '26-0007', type: 'At-need', serviceType: 'Direct Cremation', decedent: 'Vivian Esther...', dateOfDeath: '2026-02-12', createdAtDate: '2026-02-09', pickupLocation: 'Monument H...', paymentStatus: 'Unpaid', balanceDue: 1910.00, totalPaid: 0, informant: 'Denise Francine', informantPhone: '605-389-7415', caseManager: 'Dean Moncur', funeralDirector: 'Dean Moncur', stage: 'Customer' },
      { id: '25-0050', caseId: '25-0050', type: 'At-need', serviceType: 'Direct Cremation', decedent: 'Michael Joy...', dateOfDeath: '2025-10-16', createdAtDate: '2025-10-09', pickupLocation: 'Monument H...', paymentStatus: 'Partially paid', balanceDue: 53.10, totalPaid: 4249.98, informant: 'Michael Joseph', informantPhone: '218-310-0686', caseManager: 'Dean Moncur', funeralDirector: 'Dean Moncur', stage: 'Customer' },
    ]);
    console.log('🌱 Seeded cases');
  }
}

mongoose.connection.once('open', () => {
  seedIfNeeded().catch((err) => console.error('❌ Seed error:', err.message));
});

// ─── STRIPE ROUTES ───────────────────────────────────────────────────────
app.use('/api/stripe', require('./routes/stripe'));

// ─── GENERIC CRUD FACTORY ────────────────────────────────────────────────
// Reduces boilerplate for Package / Casket / Vault / Keepsake / Lid routes.
function crudRouter(Model, resourceName) {
  const router = express.Router();

  router.get('/', async (req, res) => {
    try {
      const filter = { active: true };
      if (req.query.category) filter.category = req.query.category;
      const items = await Model.find(filter).sort({ createdAt: 1 });
      res.json({ success: true, data: items });
    } catch (err) { errorResponse(res, err); }
  });

  router.post('/', async (req, res) => {
    try {
      const item = await Model.create({ ...req.body, active: true });
      res.status(201).json({ success: true, data: item });
    } catch (err) { errorResponse(res, err); }
  });

  router.put('/:id', async (req, res) => {
    try {
      if (!ensureObjectId(req.params.id, res)) return;
      const item = await Model.findByIdAndUpdate(req.params.id, req.body, { new: true, runValidators: true });
      if (!item) throw new NotFoundError(resourceName);
      res.json({ success: true, data: item });
    } catch (err) { errorResponse(res, err); }
  });

  router.delete('/:id', async (req, res) => {
    try {
      if (!ensureObjectId(req.params.id, res)) return;
      const item = await Model.findByIdAndUpdate(req.params.id, { active: false }, { new: true });
      if (!item) throw new NotFoundError(resourceName);
      res.json({ success: true, message: `${resourceName} deleted successfully.` });
    } catch (err) { errorResponse(res, err); }
  });

  return router;
}

app.use('/api/packages',  crudRouter(Package,  'Package'));
app.use('/api/caskets',   crudRouter(Casket,   'Casket'));
app.use('/api/vaults',    crudRouter(Vault,    'Vault'));
app.use('/api/keepsakes', crudRouter(Keepsake, 'Keepsake'));
app.use('/api/lids',      crudRouter(Lid,      'Lid'));

// ─── QUESTIONS ───────────────────────────────────────────────────────────
app.get('/api/questions', async (req, res) => {
  try {
    const result = await Question.find({ active: true }).sort({ order: 1 });
    res.json({ success: true, data: result });
  } catch (err) { errorResponse(res, err); }
});

app.post('/api/questions', async (req, res) => {
  try {
    requireFields(req.body, ['question', 'type']);
    const item = await Question.create({ ...req.body, active: true });
    res.status(201).json({ success: true, data: item });
  } catch (err) { errorResponse(res, err); }
});

app.put('/api/questions/:id', async (req, res) => {
  try {
    if (!req.params.id) throw new ValidationError('Question ID is required.');
    const item = await Question.findOneAndUpdate(
      { $or: [{ id: req.params.id }, { _id: mongoose.isValidObjectId(req.params.id) ? req.params.id : null }] },
      req.body,
      { new: true, runValidators: true }
    );
    if (!item) throw new NotFoundError('Question');
    res.json({ success: true, data: item });
  } catch (err) { errorResponse(res, err); }
});

app.delete('/api/questions/:id', async (req, res) => {
  try {
    if (!req.params.id) throw new ValidationError('Question ID is required.');
    const item = await Question.findOneAndUpdate(
      { $or: [{ id: req.params.id }, { _id: mongoose.isValidObjectId(req.params.id) ? req.params.id : null }] },
      { active: false },
      { new: true }
    );
    if (!item) throw new NotFoundError('Question');
    res.json({ success: true, message: 'Question deleted successfully.' });
  } catch (err) { errorResponse(res, err); }
});

// ─── CASES ───────────────────────────────────────────────────────────────
app.get('/api/cases', async (req, res) => {
  try {
    const { status } = req.query;
    const filter = {};
    if (status) {
      const allowed = ['Paid', 'Unpaid', 'Partially paid'];
      if (!allowed.map(s => s.toLowerCase()).includes(status.toLowerCase())) {
        throw new ValidationError(
          `Invalid status filter "${status}". Allowed values: ${allowed.join(', ')}.`,
          'status'
        );
      }
      filter.paymentStatus = new RegExp(`^${status}$`, 'i');
    }
    const result = await Case.find(filter).sort({ createdAtDate: -1, createdAt: -1 });
    res.json({ success: true, data: result });
  } catch (err) { errorResponse(res, err); }
});

app.get('/api/cases/:id', async (req, res) => {
  try {
    if (!req.params.id) throw new ValidationError('Case ID is required.');
    const c = await Case.findOne({ $or: [{ id: req.params.id }, { caseId: req.params.id }] });
    if (!c) throw new NotFoundError(`Case "${req.params.id}"`);
    res.json({ success: true, data: c });
  } catch (err) { errorResponse(res, err); }
});

app.post('/api/cases', async (req, res) => {
  try {
    const year  = new Date().getFullYear().toString().slice(-2);
    const count = await Case.countDocuments({ caseId: new RegExp(`^${year}-`) });
    const num   = String(count + 1).padStart(4, '0');
    const today = new Date().toISOString().split('T')[0];

    const newCase = await Case.create({
      id:             `${year}-${num}`,
      caseId:         `${year}-${num}`,
      createdAtDate:  today,
      paymentStatus:  'Unpaid',
      balanceDue:     0,
      totalPaid:      0,
      caseManager:    'Dean Moncur',
      funeralDirector:'Dean Moncur',
      ...req.body,
    });

    res.status(201).json({ success: true, data: newCase });
  } catch (err) { errorResponse(res, err); }
});

app.put('/api/cases/:id', async (req, res) => {
  try {
    if (!req.params.id) throw new ValidationError('Case ID is required.');
    const updated = await Case.findOneAndUpdate(
      { id: req.params.id },
      req.body,
      { new: true, runValidators: true }
    );
    if (!updated) throw new NotFoundError(`Case "${req.params.id}"`);
    res.json({ success: true, data: updated });
  } catch (err) { errorResponse(res, err); }
});

app.delete('/api/cases/:id', async (req, res) => {
  try {
    if (!req.params.id) throw new ValidationError('Case ID is required.');
    const deleted = await Case.findOneAndDelete({ id: req.params.id });
    if (!deleted) throw new NotFoundError(`Case "${req.params.id}"`);
    res.json({ success: true, message: `Case "${req.params.id}" deleted successfully.` });
  } catch (err) { errorResponse(res, err); }
});

// ─── ORDERS ──────────────────────────────────────────────────────────────
app.post('/api/orders', async (req, res) => {
  try {
    const {
      selectedPackage, casket, vault,
      keepsakes: selectedKeepsakes,
      keepsakeData,
      details, services, serviceQuestions,
      payment,
    } = req.body;

    // ── Required field checks ──
    if (!selectedPackage) {
      throw new ValidationError('A service package must be selected to place an order.', 'selectedPackage');
    }
    if (!payment || !payment.method) {
      throw new ValidationError('Payment method is required.', 'payment.method');
    }
    if (!['stripe', 'pay_later'].includes(payment.method)) {
      throw new ValidationError(
        `Invalid payment method "${payment.method}". Must be "stripe" or "pay_later".`,
        'payment.method'
      );
    }
    if (payment.method === 'stripe' && !payment.paymentIntentId) {
      throw new ValidationError(
        'A Stripe Payment Intent ID is required when paying by card.',
        'payment.paymentIntentId'
      );
    }

    // ── Recalculate total server-side ──
    let baseTotal = selectedPackage?.price || 0;
    if (casket) baseTotal += casket.price || 0;
    if (vault)  baseTotal += (vault.price || 0) + 500; // vault setup fee

    if (selectedKeepsakes && typeof selectedKeepsakes === 'object' && !Array.isArray(selectedKeepsakes)) {
      Object.entries(selectedKeepsakes).forEach(([id, qty]) => {
        const data = (keepsakeData || []).find(k => String(k.id || k._id) === String(id));
        if (data && qty > 0) baseTotal += data.price * qty;
      });
    }

    if (Array.isArray(serviceQuestions) && services) {
      serviceQuestions.forEach(q => {
        const answer = services[q.id];
        if (q.type === 'radio' && answer) {
          const opt = q.options?.find(o => o.value === answer);
          if (opt?.price > 0) baseTotal += opt.price;
        }
        if (q.type === 'counter' && answer > 0) {
          baseTotal += answer * (q.pricePerUnit || 0);
        }
        if (q.type === 'checkbox' && Array.isArray(answer)) {
          answer.forEach(val => {
            const opt = q.options?.find(o => o.value === val);
            if (opt?.price > 0) baseTotal += opt.price;
          });
        }
      });
    }

    const tax           = baseTotal * 0.062;
    const processingFee = baseTotal * 0.032;
    const total         = baseTotal + tax + processingFee;

    // ── Stripe payment verification ──
    const isStripePaid = payment.method === 'stripe' && payment.paymentIntentId;

    if (isStripePaid) {
      if (!process.env.STRIPE_SECRET_KEY) {
        throw new AppError(
          'Payment processing is not configured. Please contact support or choose "Pay Later".',
          503,
          'PAYMENT_SERVICE_UNAVAILABLE'
        );
      }
      try {
        const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
        const pi = await stripe.paymentIntents.retrieve(payment.paymentIntentId);

        if (pi.status === 'canceled') {
          throw new PaymentError('This payment was canceled. Please start a new checkout session.');
        }
        if (pi.status === 'requires_payment_method') {
          throw new PaymentError('Payment failed. Please check your card details and try again.');
        }
        if (pi.status !== 'succeeded') {
          throw new PaymentError(
            `Payment is not yet complete (status: ${pi.status}). Please complete your payment and try again.`
          );
        }
      } catch (stripeErr) {
        // Re-throw our own PaymentErrors
        if (stripeErr instanceof PaymentError) throw stripeErr;
        // Stripe API errors (e.g. invalid key, network)
        if (stripeErr.type === 'StripeAuthenticationError') {
          throw new AppError('Payment service authentication failed. Contact support.', 502, 'STRIPE_AUTH_ERROR');
        }
        if (stripeErr.type === 'StripeConnectionError') {
          throw new AppError('Could not reach payment service. Please try again in a moment.', 502, 'STRIPE_NETWORK_ERROR');
        }
        // Non-fatal: log and continue
        console.warn('⚠️  Stripe verification warning:', stripeErr.message);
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
      serviceType:     selectedPackage.name || '',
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
      informantPhone:  payment.phone || '',
      caseManager:     'Dean Moncur',
      funeralDirector: 'Dean Moncur',
      stage:           'Customer',
      paymentIntentId: payment.paymentIntentId || '',
      paymentMethod:   isStripePaid ? 'stripe' : 'pay_later',
      orderDetails:    req.body,
      orderTotal:      total,
    });

    res.status(201).json({ success: true, caseId: newCase.caseId, total });
  } catch (err) { errorResponse(res, err); }
});

// ─── STATS ───────────────────────────────────────────────────────────────
app.get('/api/stats', async (req, res) => {
  try {
    const allCases = await Case.find();
    res.json({
      success: true,
      data: {
        totalCases:    allCases.length,
        unpaid:        allCases.filter(c => c.paymentStatus === 'Unpaid').length,
        paid:          allCases.filter(c => c.paymentStatus === 'Paid').length,
        partiallyPaid: allCases.filter(c => c.paymentStatus === 'Partially paid').length,
        totalRevenue:  allCases.reduce((sum, c) => sum + (c.totalPaid  || 0), 0),
        balanceDue:    allCases.reduce((sum, c) => sum + (c.balanceDue || 0), 0),
      },
    });
  } catch (err) { errorResponse(res, err); }
});

// ─── 404 HANDLER ─────────────────────────────────────────────────────────
app.use((req, res) => {
  res.status(404).json({
    success: false,
    error: {
      code:    'ROUTE_NOT_FOUND',
      message: `The endpoint "${req.method} ${req.path}" does not exist.`,
    },
  });
});

// ─── GLOBAL ERROR HANDLER ────────────────────────────────────────────────
// Catches anything passed via next(err) or unhandled sync throws in Express
app.use((err, _req, res, _next) => {
  errorResponse(res, err);
});

// ─── UNHANDLED PROMISE REJECTIONS ────────────────────────────────────────
process.on('unhandledRejection', (reason) => {
  console.error('❌ Unhandled Promise Rejection:', reason);
  // Don't crash in production — log and continue
});

process.on('uncaughtException', (err) => {
  console.error('❌ Uncaught Exception:', err.message);
  process.exit(1); // Unrecoverable — let process manager restart
});

// ─── START ───────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 4000;
const server = app.listen(PORT, () =>
  console.log(`✅ Backend running on http://localhost:${PORT} [${process.env.NODE_ENV || 'development'}]`)
);

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`❌ Port ${PORT} is already in use. Stop the other process or change PORT in backend/.env.`);
  } else {
    console.error('❌ Server error:', err.message);
  }
  process.exit(1);
});