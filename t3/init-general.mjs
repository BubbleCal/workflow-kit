import {initInstance} from './init.mjs';

export function initGeneral(root, spec) {
  return initInstance(root, spec, {requiredProfile: 'general'});
}
