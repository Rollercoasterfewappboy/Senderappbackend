function isAllowedSocketOrigin(origin, allowedOrigins) {
  return !origin || origin === 'null' || origin === 'file://' || allowedOrigins.has(origin);
}

module.exports = { isAllowedSocketOrigin };
