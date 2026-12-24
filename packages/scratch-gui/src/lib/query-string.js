/**
 * Parse a URL's query string.
 * @param {string} search The query string, with or without its leading "?".
 * @returns {object} The value of each parameter, or an array of values if a parameter is repeated.
 */
const parse = search => {
    const params = new URLSearchParams(search);
    const result = Object.create(null);
    for (const key of params.keys()) {
        const values = params.getAll(key);
        result[key] = values.length > 1 ? values : values[0];
    }
    return result;
};

/**
 * Build a query string, without its leading "?".
 * @param {object} params The parameters. Undefined ones are left out, and null ones have no value.
 * @returns {string} The encoded query string.
 */
const stringify = params => Object.keys(params)
    .filter(key => typeof params[key] !== 'undefined')
    .map(key => {
        const name = encodeURIComponent(key);
        return params[key] === null ? name : `${name}=${encodeURIComponent(params[key])}`;
    })
    .join('&');

export {
    parse,
    stringify
};
