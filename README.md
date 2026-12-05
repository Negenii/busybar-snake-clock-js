# Snake Clock for the BUSY Bar

A clock for the [BUSY Bar](https://busy.app) inspired by an old phone game. A snake eating apples around the time.

![The clock at 12:59 and 13:00](docs/snake.gif)

## Install

Find **Snake Clock** in the BUSY Apps Catalog and install it.

## Technical guts

With JavaScript on the bar a few thousand times slower than on a laptop, every minute planned ahead in small slices between frames: a path to every apple, a check for a way back to the snake's own tail, and the last moves into the time. The next minute ready by about :15. Playing a plan: one 72x16 bitmap per step, 10 frames per second.

## Build

Only if you want to build it yourself:

```sh
npm ci
npm run build
```

Package: `dist/me.negenii.snake-clock.tgz`. For checking every plan of the planner on a computer: `node tools/check.mjs`.

## Credits and license

BUSY Bar picture in `docs/`: Flipper Devices' render, used under CC-BY 4.0.

Code: MIT
