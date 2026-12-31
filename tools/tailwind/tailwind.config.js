const path = require('path');

const root = path.resolve(__dirname, '../..').replace(/\\/g, '/');

/** @type {import('tailwindcss').Config} */
module.exports = {
  content: [
    `${root}/index.html`,
    `${root}/about/**/*.html`,
    `${root}/js/*.js`,
    `${root}/gallery/shop.js`,
    `${root}/gallery/shop-ui.html`,
    `${root}/gallery/index.html`,
    `${root}/tools/build_gallery.py`,
    `${root}/gallery/a/20260702_00981.html`,
    `${root}/gallery/a/20260713_00361.html`,
    `${root}/gallery/a/20260310_0001.html`,
    `${root}/gallery/a/20260515_03883.html`,
  ],
  safelist: [],
  theme: {
    extend: {},
  },
  plugins: [],
};
