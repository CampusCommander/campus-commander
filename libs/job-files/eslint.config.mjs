import baseConfig, { serverPromiseRules } from '../../eslint.config.mjs';

export default [...baseConfig, { files: ['**/*.ts'], ...serverPromiseRules }];
