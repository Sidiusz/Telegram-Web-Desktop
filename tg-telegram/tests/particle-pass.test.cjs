'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { twdDrawTile, twdTileBounds, patchParticlePass } = require('../electron/tg-particle-pass.cjs');

const tile = { scale: 1, size: 320, particleCount: 3072 };
const thumb = { kind: 'media', cssWidth: 20, cssHeight: 20, tileOffsetX: 10, tileOffsetY: 50,
    isVisible: true, dpr: 1 };

test('interior spoiler draws one copy per particle with room for bilinear filtering', () => {
    const calls = [];
    const pass = { draw: (...v) => calls.push(v), setScissorRect: (...v) => calls.push(v) };
    const t = { ...tile };
    twdDrawTile(pass, t, [thumb], true, 0);
    assert.deepEqual(calls, [[8,48,24,26], [4,3072,0,12288]]);
    assert.equal(t.twdClipped, true);
    twdDrawTile(pass, t, [thumb], false, 1200);
    assert.deepEqual(calls[2], [4,12288]);
    assert.equal(t.twdClipped, false);
});

test('seams, reveal ripples, resizing and previously hidden previews are covered', () => {
    for (const change of [{ tileOffsetX: 1 }, { tileOffsetY: 304 }, { reveal: {} }, { cssWidth: 405 }]) {
        assert.equal(twdTileBounds([thumb,{...thumb,...change}],tile,0),undefined);
    }
    const hidden = { ...thumb, tileOffsetX: 312, appearedAt: 120, isVisible: false };
    assert.equal(twdTileBounds([thumb,hidden],tile,310),undefined);
    assert.deepEqual(twdTileBounds([thumb,hidden],tile,321),twdTileBounds([thumb],tile,321));
    hidden.isDirty = true;
    assert.equal(twdTileBounds([thumb,hidden],tile,321),undefined);
    for (const scale of [1,1.25,1.5,2]) {
        const t = {...tile,scale,size:Math.round(320*scale)};
        const views = [thumb,{...thumb,cssWidth:30.3,cssHeight:79.2,tileOffsetX:84.3,tileOffsetY:88.1,dpr:scale}];
        const [x,y,w,h] = twdTileBounds(views,t,500);
        for (const v of views) {
            const ratio = Math.round(v.cssHeight*v.dpr) / Math.round(v.cssWidth*v.dpr);
            assert.ok(x <= v.tileOffsetX*scale-1 && y <= v.tileOffsetY*scale-1);
            assert.ok(x+w >= (v.tileOffsetX+v.cssWidth)*scale+1);
            assert.ok(y+h >= (v.tileOffsetY+v.cssWidth*ratio)*scale+1);
        }
    }
    assert.equal(patchParticlePass('unrecognized shader'), 'unrecognized shader');
});
