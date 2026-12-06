const { DateTime } = require('luxon');

const smsPlaceholderService = {
  PLACEHOLDERS: {
    recipient: {
      '{RECIPIENT_NUMBER}': { label: 'Recipient Phone Number', example: '+15551234567', category: 'Recipient Data' },
      '{RECIPIENT_NAME}': { label: 'Recipient Name', example: 'Customer', category: 'Recipient Data', derived: true },
    },
    system: {
      '{CURRENT_DATE}': { label: 'Current Date', example: '2/20/2026', category: 'Date & Time' },
      '{CURRENT_TIME}': { label: 'Current Time', example: '2:30 PM', category: 'Date & Time' },
      '{CURRENT_DATE_ISO}': { label: 'Current Date (ISO)', example: '2026-02-20', category: 'Date & Time' },
      '{CURRENT_YEAR}': { label: 'Current Year', example: '2026', category: 'Date & Time' },
      '{CURRENT_MONTH}': { label: 'Current Month', example: 'February', category: 'Date & Time' },
      '{CURRENT_DAY}': { label: 'Current Day', example: '20', category: 'Date & Time' },
      '{CURRENT_DAY_OF_WEEK}': { label: 'Current Day of Week', example: 'Friday', category: 'Date & Time' },
    },
    generated: {
      '{RANDOM_NUMBER10}': { label: 'Random 10-Digit Number', example: '1234567890', category: 'Generated Data' },
      '{RANDOM_STRING}': { label: 'Random String', example: 'aB3xYz9', category: 'Generated Data' },
      '{RANDOM_MD5}': { label: 'Random MD5 Hash', example: '5d41402abc4b2a76b9719d911017c592', category: 'Generated Data' },
      '{RANDOM_PATH}': { label: 'Random Path', example: '/path/to/resource', category: 'Generated Data' },
      '{RANDLINK}': { label: 'Random Link', example: 'https://example.com/track/abc123xyz', category: 'Generated Data' },
    },
    fake_company: {
      '{FAKE_COMPANY}': { label: 'Fake Company Name', example: 'TechNova Solutions', category: 'Fake Company Data' },
      '{FAKE_COMPANY_EMAIL}': { label: 'Fake Company Email', example: 'contact@technova.com', category: 'Fake Company Data' },
      '{FAKE_COMPANY_EMAIL_AND_FULLNAME}': { label: 'Fake Company Email and Full Name', example: 'John Smith <contact@technova.com>', category: 'Fake Company Data' },
    },
  },

  getPlaceholderMap() {
    if (this._placeholderMap) return this._placeholderMap;
    this._placeholderMap = {};
    Object.values(this.PLACEHOLDERS).forEach((category) => {
      Object.entries(category).forEach(([placeholder, info]) => {
        this._placeholderMap[placeholder.toLowerCase()] = { placeholder, ...info };
      });
    });
    return this._placeholderMap;
  },

  normalizePlaceholderKey(placeholder) {
    if (!placeholder || typeof placeholder !== 'string') return placeholder;
    return placeholder.replace(/\|.*(?=})/, '').trim().toLowerCase();
  },

  extractPlaceholders(text) {
    if (!text || typeof text !== 'string') return [];
    const regex = /(\[([A-Za-z0-9_]+)(?:\|([^\]]*))?\])|(\{([A-Za-z0-9_]+)(?:\|([^}]*))?\})/g;
    const placeholders = [];
    let match;
    while ((match = regex.exec(text)) !== null) {
      const full = match[1] || match[4];
      const key = match[2] || match[5];
      const fallback = match[3] || match[6] || null;
      const placeholder = full.startsWith('{') ? `{${key}}` : `[${key}]`;
      placeholders.push({ full, placeholder, key, fallback });
    }
    return placeholders;
  },

  isValidPlaceholder(placeholder) {
    const cleanKey = this.normalizePlaceholderKey(placeholder);
    return Boolean(this.getPlaceholderMap()[cleanKey]);
  },

  getPlaceholderInfo(placeholder) {
    const cleanKey = this.normalizePlaceholderKey(placeholder);
    return this.getPlaceholderMap()[cleanKey] || null;
  },

  resolveRecipientField(placeholder, recipient = {}) {
    if (!recipient || typeof recipient !== 'object') return null;
    const key = this.normalizePlaceholderKey(placeholder);
    if (key === '{recipient_number}' || key === '[recipient_number]') {
      return recipient.recipientNumber || recipient.phone || recipient.number || '';
    }
    if (key === '{recipient_name}' || key === '[recipient_name]') {
      const candidate = recipient.recipientName || recipient.name;
      if (candidate && String(candidate).trim()) return String(candidate).trim();
      if (recipient.recipientNumber) return recipient.recipientNumber;
      return 'Customer';
    }
    return null;
  },

  resolveSystemField(placeholder, timezone = 'UTC') {
    try {
      const tz = timezone || 'UTC';
      const now = DateTime.now().setZone(tz).isValid ? DateTime.now().setZone(tz) : DateTime.now();
      const key = this.normalizePlaceholderKey(placeholder);
      const formats = {
        '{current_date}': () => now.toFormat('M/d/yyyy'),
        '{current_time}': () => now.toFormat('h:mm a'),
        '{current_date_iso}': () => now.toFormat('yyyy-MM-dd'),
        '{current_year}': () => String(now.year),
        '{current_month}': () => now.toFormat('MMMM'),
        '{current_day}': () => String(now.day),
        '{current_day_of_week}': () => now.toFormat('EEEE'),
      };
      return formats[key] ? formats[key]() : null;
    } catch (error) {
      console.error(`Error resolving system field ${placeholder}:`, error);
      return null;
    }
  },

  generateRandomNumber10() {
    return Math.floor(1000000000 + Math.random() * 9000000000).toString();
  },

  generateRandomString() {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    const len = 7 + Math.floor(Math.random() * 4);
    let result = '';
    for (let i = 0; i < len; i += 1) {
      result += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    return result;
  },

  generateRandomMD5() {
    return require('crypto').createHash('md5').update(Math.random().toString()).digest('hex');
  },

  generateRandomPath() {
    const segments = ['user', 'data', 'files', 'documents', 'assets', 'media', 'uploads'];
    const randomSegments = [];
    const length = 2 + Math.floor(Math.random() * 3);
    for (let i = 0; i < length; i += 1) {
      randomSegments.push(`${segments[Math.floor(Math.random() * segments.length)]}${Math.floor(Math.random() * 1000)}`);
    }
    return `/${randomSegments.join('/')}`;
  },

  generateRandomLink() {
    const baseUrl = 'https://example.com/track';
    const trackId = Math.random().toString(36).substring(2, 8) + Math.random().toString(36).substring(2, 8);
    return `${baseUrl}/${trackId}`;
  },

  generateFakeCompanyName() {
    const prefixes = ['Tech', 'Data', 'Digital', 'Smart', 'Cloud', 'Web', 'Cyber', 'Next', 'Prime', 'Ultra', 'Pro', 'Mega', 'Elite'];
    const suffixes = ['Nova', 'Solutions', 'Systems', 'Labs', 'Hub', 'Works', 'Wave', 'Stream', 'Tech', 'Sync', 'Flow', 'Link', 'Direct'];
    const prefix = prefixes[Math.floor(Math.random() * prefixes.length)];
    const suffix = suffixes[Math.floor(Math.random() * suffixes.length)];
    return `${prefix}${suffix}`;
  },

  generateFakeCompanyEmail() {
    const companyName = this.generateFakeCompanyName();
    const domains = ['com', 'net', 'io', 'co', 'org', 'us'];
    const domain = domains[Math.floor(Math.random() * domains.length)];
    return `contact@${companyName.toLowerCase()}.${domain}`;
  },

  generateFakeCompanyEmailAndFullName() {
    const firstNames = ['John', 'Jane', 'Michael', 'Sarah', 'James', 'Emily', 'David', 'Lisa', 'Robert', 'Jennifer'];
    const lastNames = ['Smith', 'Johnson', 'Williams', 'Brown', 'Jones', 'Garcia', 'Miller', 'Davis', 'Rodriguez', 'Martinez'];
    const firstName = firstNames[Math.floor(Math.random() * firstNames.length)];
    const lastName = lastNames[Math.floor(Math.random() * lastNames.length)];
    const email = this.generateFakeCompanyEmail();
    return `${firstName} ${lastName} <${email}>`;
  },

  resolveGeneratedField(placeholder) {
    const key = this.normalizePlaceholderKey(placeholder);
    const mapping = {
      '{random_number10}': () => this.generateRandomNumber10(),
      '{random_string}': () => this.generateRandomString(),
      '{random_md5}': () => this.generateRandomMD5(),
      '{random_path}': () => this.generateRandomPath(),
      '{randlink}': () => this.generateRandomLink(),
    };
    return mapping[key] ? mapping[key]() : null;
  },

  resolveFakeCompanyField(placeholder) {
    const key = this.normalizePlaceholderKey(placeholder);
    const mapping = {
      '{fake_company}': () => this.generateFakeCompanyName(),
      '{fake_company_email}': () => this.generateFakeCompanyEmail(),
      '{fake_company_email_and_fullname}': () => this.generateFakeCompanyEmailAndFullName(),
    };
    return mapping[key] ? mapping[key]() : null;
  },

  render(template, recipient = {}, options = {}) {
    if (!template || typeof template !== 'string') return '';
    const timezone = options.timezone || 'UTC';
    let result = template;
    const placeholders = this.extractPlaceholders(template);

    for (const ph of placeholders) {
      const info = this.getPlaceholderInfo(ph.placeholder);
      let value = null;
      if (info) {
        const key = this.normalizePlaceholderKey(info.placeholder);
        if (this.PLACEHOLDERS.recipient[info.placeholder] || key === '{recipient_number}' || key === '{recipient_name}') {
          value = this.resolveRecipientField(info.placeholder, recipient);
        } else if (this.PLACEHOLDERS.system[info.placeholder]) {
          value = this.resolveSystemField(info.placeholder, timezone);
        } else if (this.PLACEHOLDERS.generated[info.placeholder]) {
          value = this.resolveGeneratedField(info.placeholder);
        } else if (this.PLACEHOLDERS.fake_company[info.placeholder]) {
          value = this.resolveFakeCompanyField(info.placeholder);
        }
      }
      if ((value === null || value === undefined || value === '') && ph.fallback) {
        value = ph.fallback;
      }
      result = result.replace(ph.full, value !== null && value !== undefined ? String(value) : '');
    }
    return result;
  },

  validateTemplate(template) {
    if (!template || typeof template !== 'string') {
      return { isValid: true, errors: [], warnings: [], placeholdersFound: [] };
    }
    const placeholders = this.extractPlaceholders(template);
    const errors = [];
    const warnings = [];
    const validPlaceholders = [];
    for (const ph of placeholders) {
      if (this.isValidPlaceholder(ph.full)) {
        validPlaceholders.push(ph.full);
      } else {
        errors.push(`Unknown placeholder: ${ph.full}`);
      }
    }
    return { isValid: errors.length === 0, errors, warnings, placeholdersFound: validPlaceholders };
  },

  getPlaceholdersByCategory() {
    return Object.entries(this.PLACEHOLDERS).reduce((acc, [category, items]) => {
      acc[category] = Object.entries(items).map(([placeholder, value]) => ({ placeholder, ...value }));
      return acc;
    }, {});
  },
};

module.exports = smsPlaceholderService;
