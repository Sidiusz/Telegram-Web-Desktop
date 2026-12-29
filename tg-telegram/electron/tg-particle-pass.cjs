'use strict';

// Web A simulates one repeating particle tile for all media spoilers. A small
// thumbnail samples only a rectangle of this tile. Include the bilinear taps,
// rounding of the backing store and the radius of a particle at a tile seam.
function twdTileBounds(views, tile, now) {
    const { size, scale } = tile;
    let left = size, top = size, right = 0, bottom = 0;
    for (const view of views.values()) {
        if (view.kind !== 'media' || view.isRevealed || !view.cssWidth || !view.cssHeight) continue;
        if (view.reveal) return;
        // The worker can paint a dirty or fading view outside the viewport.
        // A settled hidden view won't sample the tile until setVisible marks it dirty.
        if (!view.isVisible && !view.isDirty && now - view.appearedAt >= 200) continue;
        if (view.cssWidth < 2 || view.dpr < 1) return;
        const x = view.tileOffsetX * scale, y = view.tileOffsetY * scale;
        // The shader uses canvas.width / cssWidth on both axes.
        const ratio = (view.cssHeight * view.dpr + 0.5) / (view.cssWidth * view.dpr - 0.5);
        left = Math.min(left, Math.floor(x) - 2);
        top = Math.min(top, Math.floor(y) - 2);
        right = Math.max(right, Math.ceil(x + view.cssWidth * scale) + 2);
        bottom = Math.max(bottom, Math.ceil(y + view.cssWidth * ratio * scale) + 2);
    }
    const edge = Math.ceil(scale) + 1;
    if (!(left >= edge && top >= edge && right <= size - edge && bottom <= size - edge &&
        right > left && bottom > top)) return;
    return [left, top, right - left, bottom - top];
}

function twdDrawTile(pass, tile, views, moving, now) {
    const rect = moving && twdTileBounds(views, tile, now);
    tile.twdClipped = !!rect;
    if (rect) {
        pass.setScissorRect(...rect);
        // firstInstance selects the one-copy path in the same native pipeline.
        pass.draw(4, tile.particleCount, 0, tile.particleCount * 4);
    } else {
        pass.draw(4, tile.particleCount * 4);
    }
}

function patchParticlePass(source) {
    const vertex = 'let particle = render_particles[instance_index / COPIES_PER_PARTICLE];';
    const copy = 'let copy = instance_index % COPIES_PER_PARTICLE;';
    const draw = 'i.draw(4,n.particleCount*4)';
    const update = 'if(a){let e=G(O);(o||e.shouldReset)&&(e.shouldReset&&!i&&le(O,e),ce(O,l,e,o?r:0)';
    const start = 'function ce(e,t,n,r){q(e.device,n,r),K(e,t,n);';
    const animate = 'f=n&&(!!t.reveal||d||H(t,e)<1)';
    const emoji = 'if(a&&!d)return;let f=Math.round(l*r)';
    const markers = [vertex, copy, draw, update, start, animate, emoji, 'size:320,density:.03,particleSize:2',
        't.rects.filter(e=>!e.isEmoji)', 'let p=u&&n.particleCount>0', 'v={radius:-1,edge:0}',
        'scene.reveal.z - distance(input.position.xy, scene.reveal.xy)',
        'tile_position = sample_position / scene.viewport.z * scene.tile.z + scene.tile.xy',
        'const COPIES_PER_PARTICLE: u32 = 4u;', 'b.forEach(t=>{if(!t.cssWidth||!t.cssHeight)return;let n=U(t)'];
    if (!markers.every(s => source.includes(s) && source.indexOf(s) === source.lastIndexOf(s))) return source;
    // Rebuild the complete tile before a paused or newly revealed view can
    // sample outside the old scissor. Keep the simulation clock unchanged.
    return source.replace(vertex, [
        'let base = render_params.system.x * COPIES_PER_PARTICLE;',
        'let single = instance_index >= base;',
        'let index = select(instance_index / COPIES_PER_PARTICLE, instance_index - base, single);',
        'let particle = render_particles[index];',
    ].join('\n')).replace(copy, 'let copy = select(instance_index % COPIES_PER_PARTICLE, 0u, single);')
        .replace(update, 'if(a){let tile=G(O);(o||tile.shouldReset||tile.twdClipped)&&' +
            '(tile.shouldReset&&!i&&le(O,tile),ce(O,l,tile,o?r:0,o,e)')
        .replace(start, 'function ce(e,t,n,r,moving,now){if(moving||!n.twdClipped){q(e.device,n,r),K(e,t,n)}')
        .replace(draw, 'twdDrawTile(i,n,b,moving,now)')
        // A text canvas can contain only emoji masks. There are no particles
        // to advance. Dirty frames and reveal events still paint immediately.
        .replace(animate, 'f=n&&(!!t.reveal||d&&(a||t.particleCount>0||t.shouldUpdateRects)||H(t,e)<1)')
        // Before the reveal starts, the fragment shader discards every pixel
        // of a fully concealed emoji. Skip its uniform upload and draw.
        .replace(emoji, 'if(a&&!d||d&&!a&&i.radius<0)return;let f=Math.round(l*r)')
        + '\n' + twdTileBounds.toString() + '\n' + twdDrawTile.toString() + '\n';
}

module.exports = { patchParticlePass, twdTileBounds, twdDrawTile };
