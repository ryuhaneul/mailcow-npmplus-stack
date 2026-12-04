export default async function aclAuditRoutes(app, { audit }) {
  app.get('/api/admin/acl-audit', async () => audit.read());
}
