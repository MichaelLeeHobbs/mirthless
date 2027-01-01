# 47 — Extension Catalog

The list of what is built in. Nothing in it can be turned off (D-692).

## API Tests

- [ ] `GET /extensions` — returns every built-in extension: 13 connectors and 9 data types
- [ ] `GET /extensions/:id` — returns extension detail
- [ ] `GET /extensions/:id` — returns 404 for unknown ID
- [ ] Requires authentication (401 without token)
- [ ] Requires settings:read permission

## UI Tests

- [ ] Navigate to Extensions page
- [ ] Table shows all 22 extensions, SFTP, Email, Kafka and AMQP among them
- [ ] Each row shows name, type chip, version, description, capabilities
- [ ] Connector type shows blue chip, Data Type shows purple chip
- [ ] Capabilities shown as chips (source, destination, inbound, outbound)
- [ ] Loading skeleton shows while data loads
- [ ] Error alert shown on API failure
