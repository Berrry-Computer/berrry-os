// What build.sh bundles: isomorphic-git and its fetch-based HTTP client.
module.exports = { git: require('isomorphic-git'), http: require('isomorphic-git/http/web') };
