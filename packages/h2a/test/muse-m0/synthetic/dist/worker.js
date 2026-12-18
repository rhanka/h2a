// Same fork defaults as the identity worker. No imports from the kit.
process.send({ clean: process.execArgv.length === 0 && process.connected })
process.disconnect()
