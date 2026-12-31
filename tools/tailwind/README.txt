Tailwind CSS 3.4.17 build instructions (no node_modules in repo)

Install tailwindcss@3.4.17 in a temporary folder outside the site:
  mkdir tw_build && cd tw_build
  npm init -y
  npm install --save-exact tailwindcss@3.4.17

Build minified css/tailwind.css from the site root:
  npx --prefix /path/to/tw_build tailwindcss -c tools/tailwind/tailwind.config.js -i tools/tailwind/input.css -o css/tailwind.css --minify

Or directly with the local binary:
  /path/to/tw_build/node_modules/.bin/tailwindcss -c tools/tailwind/tailwind.config.js -i tools/tailwind/input.css -o css/tailwind.css --minify

Dynamic class names: none found in js/*.js or gallery/shop.js (safelist is empty).
