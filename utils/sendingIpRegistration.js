const { normalizeIp } = require('./ipAddress.js');

function registerSelfManagedIp(user, ip, now = new Date()) {
  const previousIp = normalizeIp(user.selfManagedIp);
  const currentAuthorizedIps = user.authorizedIps || [];
  const existingSelfServiceEntry = currentAuthorizedIps.find((item) =>
    item.addedBy === 'user-self-service' && normalizeIp(item.ip) === ip
  );
  const adminManagedIps = currentAuthorizedIps.filter((item) =>
    item.addedBy !== 'user-self-service'
  );

  user.authorizedIps = adminManagedIps;
  if (!adminManagedIps.some((item) => normalizeIp(item.ip) === ip)) {
    user.authorizedIps.push(existingSelfServiceEntry ? {
      ip,
      addedBy: 'user-self-service',
      addedAt: existingSelfServiceEntry.addedAt,
      autoAdded: false,
      status: 'approved',
    } : {
      ip,
      addedBy: 'user-self-service',
      addedAt: now,
      autoAdded: false,
      status: 'approved',
    });
  }

  if (ip !== previousIp) {
    user.selfManagedIpHistory = user.selfManagedIpHistory || [];
    user.selfManagedIpHistory.push({
      oldIp: previousIp || null,
      newIp: ip,
      changedAt: now,
    });
  }

  if (!previousIp) user.selfManagedIpRegisteredAt = now;
  user.selfManagedIp = ip;
  user.selfManagedIpUpdatedAt = now;
  return user;
}

module.exports = { registerSelfManagedIp };
