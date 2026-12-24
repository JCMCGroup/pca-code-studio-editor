import {parse, stringify} from '../../../src/lib/query-string';

test('parse returns each parameter decoded', () => {
    expect({...parse('?locale=pt-br&title=My%20game+2')}).toEqual({locale: 'pt-br', title: 'My game 2'});
});

test('parse returns an array for a repeated parameter', () => {
    expect({...parse('?tutorial=one&tutorial=two')}).toEqual({tutorial: ['one', 'two']});
});

test('parse returns no parameters for an empty query string', () => {
    expect({...parse('')}).toEqual({});
});

test('parse accepts malformed escapes', () => {
    expect({...parse('?title=100%&locale=en')}).toEqual({title: '100%', locale: 'en'});
});

test('stringify encodes values and keeps null as a bare name', () => {
    expect(stringify({title: 'a & b?', is_copy: 1, original_id: null}))
        .toBe('title=a%20%26%20b%3F&is_copy=1&original_id');
});

test('stringify omits undefined values', () => {
    let missing;
    expect(stringify({a: missing, b: 'x'})).toBe('b=x');
});
