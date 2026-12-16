const path = require('node:path');
module.exports = {
  plugins: [
    require('tailwindcss')({
      content: [path.join(__dirname, 'src/workbench/**/*.tsx')],
      important: '.workbench',
      corePlugins: { preflight: false },
    }),
  ],
};
