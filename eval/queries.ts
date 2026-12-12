// The fixed query set, per room: rare and common words, AND, phrases (including a phrase of common
// words which is itself rare), prefixes, punctuation, author:, dates, and no-hit queries.
export const QUERIES: Record<string, string[]> = {
  TC39_Delegates: [
    'xylophone', 'temporal', 'the', 'array prototype', 'Array.prototype.at', '"array prototype"', 'stage 3',
    'shadow dom', 'the spec', '"the spec"', '"spec the"', '"prototype the"', '"is the" "the is"', 'decorat*', 'proto*', "don't", '@ljharb', '#tc39',
    'author:bakkot', 'author:bakkot temporal', 'author:ljh', 'temporal after:2024-01-01 before:2024-07-01',
    'the during:2023-03', 'nonexistentword', 'the nonexistentword',
  ],
  'irc-whatwg': [
    'xylophone', 'shadow dom', 'stage 3', 'the spec', '"the spec"', '"spec the"', '"prototype the"', '"is the" "the is"', 'the', 'temporal',
    'array prototype', 'Array.prototype.at', 'decorat*', 'proto*', "don't", '@annevk', '#whatwg', 'author:annevk',
    'author:hixie canvas', 'author:zcorpan', 'canvas after:2010-01-01 before:2010-02-01', 'the during:2015-06',
    'xylophone pandemonium', 'the xylophone',
  ],
};
