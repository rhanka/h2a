import { test } from 'node:test'
import { offlineTests } from './muse-m0/offline.test.mjs'

for (const definition of offlineTests) test(...definition)
