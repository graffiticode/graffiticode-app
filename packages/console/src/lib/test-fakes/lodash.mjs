// lodash is CommonJS: webpack lets components import its members by name, Node's
// ESM loader does not. Mounted tests resolve "lodash" here (auth-loader.mjs).
import _ from "lodash/lodash.js";
export const debounce = _.debounce;
export const throttle = _.throttle;
export default _;
