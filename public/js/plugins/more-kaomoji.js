// More Kaomoji: slash commands that send a kaomoji, after any text you add
// (/bear hello sends "hello ʕ•ᴥ•ʔ"). None of them uses *, and none holds a
// pair that Haven's formatting reads (__, ~~, ||, == or :name:), so each one
// arrives as typed.

export const KAOMOJI = {
  happy: '(◕‿◕)',
  joy: '(ﾉ◕ヮ◕)ﾉ✧',
  excited: 'ヽ(°〇°)ﾉ',
  sparkles: '✧･ﾟ: ✧･ﾟ:',
  love: '(♡°▽°♡)',
  blush: '(〃▽〃)',
  shy: '(⁄ ⁄•⁄ω⁄•⁄ ⁄)',
  wink: '(^_~)',
  cool: '(⌐■-■)',
  peace: '✌(◕‿-)✌',
  cuddle: '(っ´▽`)っ',
  bear: 'ʕ•ᴥ•ʔ',
  cat: '(=^･ω･^=)',
  dog: '∪･ω･∪',
  sad: '(╥﹏╥)',
  cry: '(ಥ﹏ಥ)',
  dissatisfied: '(＞﹏＜)',
  angry: '(╬ Ò﹏Ó)',
  rage: '(ノಠ益ಠ)ノ彡┻━┻',
  shock: '(⊙_⊙)',
  confused: '(・・ )?',
  stare: '(・-・)',
  facepalm: '(－‸ლ)',
  sleepy: '(－.－)zzZ',
  bow: 'm(. .)m',
  salute: '(￣^￣)ゞ',
  flex: 'ᕦ(ò-ó)ᕤ',
  fight: '(ง •̀-•́)ง',
  dance: '┏(・o・)┛♪┗(・o・)┓',
  run: 'ε=ε=┌( >-<)┘',
  magic: '(∩^o^)⊃━☆',
  hide: '┬┴┬┴┤(･-├┬┴┬┴',
};

export default {
  id: 'MoreKaomoji',
  commands: Object.entries(KAOMOJI).map(([name, face]) => ({
    name,
    args: '[text]',
    description: `Sends ${face}`,
    execute: (arg) => (arg ? `${arg} ${face}` : face),
  })),
};
