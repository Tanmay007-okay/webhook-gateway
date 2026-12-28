-- Compose-only override so the worker container reaches /mock-target over Compose DNS.
UPDATE endpoints
SET url = 'http://api:4000/mock-target'
WHERE id = '22222222-2222-2222-2222-222222222222';
