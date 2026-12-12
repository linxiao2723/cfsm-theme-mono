/*!
 * Bevel profile adapted from Glisse (src/internal/optics.ts).
 * MIT License
 * Copyright (c) 2026 Kelvin Zhang
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */function y(t){return 1-Math.sqrt(t*(2-t))}function M(t,n,e,o){const s=Math.min(13,e*.31,o);for(let a=0;a<e;a++){const r=Math.max(0,Math.abs(a+.5-e/2)-e/2+o);for(let l=0;l<n;l++){const i=Math.max(0,Math.abs(l+.5-n/2)-n/2+o),c=Math.sqrt(i*i+r*r),p=o-c,u=c>0&&p>=0&&p<s?127*y(p/s)/c:0,d=(a*n+l)*4;t[d]=128+(l<n/2?i:-i)*u,t[d+1]=128+(a<e/2?r:-r)*u,t[d+3]=255}}}let x=0;const h=new Map;function f(t,n){const e=document.createElementNS("http://www.w3.org/2000/svg",t);for(const[o,s]of Object.entries(n))e.setAttribute(o,s);return e}function v(t,n,e,o){const s=document.createElement("canvas");s.width=t,s.height=n;const a=s.getContext("2d");if(!a)return null;const r=a.createImageData(t,n);M(r.data,t,n,e),a.putImageData(r,0,0);const l=`mono-lens-${++x}`,i=f("svg",{width:0,height:0,"aria-hidden":"true"});i.style.position="absolute";const c=f("filter",{id:l,x:0,y:0,width:"100%",height:"100%","color-interpolation-filters":"sRGB"});c.append(f("feImage",{href:s.toDataURL(),preserveAspectRatio:"none",x:0,y:0,width:"100%",height:"100%",result:"map"}));const p=Math.min(26,n*.72),u=d=>f("feDisplacementMap",{in:"SourceGraphic",in2:"map",scale:p*d,xChannelSelector:"R",yChannelSelector:"G"});if(o){for(const[d,g]of[1.14,1,.86].entries()){const m=new Array(20).fill(0);m[d*6]=1,m[18]=1,c.append(u(g),f("feColorMatrix",{type:"matrix",values:m.join(" "),result:`c${d}`}))}c.append(f("feBlend",{in:"c0",in2:"c1",mode:"screen",result:"rg"})),c.append(f("feBlend",{in:"rg",in2:"c2",mode:"screen"}))}else c.append(u(1));return i.append(c),document.body.append(i),{root:i,id:l,users:0}}function b(t,n){const e=t.offsetWidth,o=t.offsetHeight;if(!e||!o||e*o>12e4)return;const s=Math.min(parseFloat(getComputedStyle(t).borderTopLeftRadius),o/2,e/2);if(!s)return;const a=[e,o,s,n].join(":"),r=h.get(a)||v(e,o,s,n);if(r)return h.set(a,r),r.users++,t.style.setProperty("--mono-lens",`url("#${r.id}")`),()=>{t.style.removeProperty("--mono-lens"),--r.users===0&&(r.root.remove(),h.delete(a))}}export{b as acquireFilter,y as displacement,M as drawMap};
