// A distant painted panorama. One linear map feeds the background, reflections and sky irradiance.
// The sun is a separate direct light. Its broad atmospheric glow belongs to the sky.
export function horizon(T, sun) {
  const w=2048, h=w/2, rgba=new Uint16Array(w*h*4);
  const {sin,cos,abs,max,min,exp,pow,PI}=Math;
  const sat=x=>min(1,max(0,x));
  const haze=new T.Color(1.55,1.87,2.08), zenith=new T.Color(.14,.45,1.13);
  const glow=new T.Color(2.9,1.66,.68), cloud=new T.Color(2.56,2.6,2.56);
  const layers=[new T.Color(.45,.72,.91),new T.Color(.18,.4,.58),new T.Color(.05,.2,.245)];
  const snow=new T.Color(2.2,2.36,2.44), c=new T.Color();
  function ridge(x){
    return .37*sin(3*x)+.23*sin(9*x)+.15*cos(21*x)+.08*sin(55*x)+.043*sin(113*x)+.026*cos(249*x)+.012*sin(511*x);
  }
  const half=T.DataUtils.toHalfFloat;
  for(let i=0;i<w;i++){
    const a=((i+.5)/w-.5)*2*PI, x=cos(a),z=sin(a);
    const bearing=x*sun.x+z*sun.z;
    const peaks=[
      .223+.106*ridge(a+2)+.155*exp(-abs(x+.45)*9)+.133*exp(-abs(x-.32)*17),
      .125+.101*ridge(a-4)+.071*abs(x),
      .006+.125*abs(x+.16)+.067*ridge(a+4.9)+.008*sin(a*891)
    ];
    for(let j=0;j<h;j++){
      const lat=((j+.5)/h-.5)*PI,y=sin(lat);
      if(y<-.012)c.setRGB(.12,.155,.115);
      else{
        const k=bearing*cos(lat)+sun.y*y;
        c.copy(haze).lerp(zenith,1-exp(-max(0,y)*3.9));
        const scatter=exp((k-1)*9);
        c.r+=glow.r*scatter;c.g+=glow.g*scatter;c.b+=glow.b*scatter;
        const t=a+lat*.66;
        const cover=.28*ridge(t)+.085*ridge(t*4+lat*19)+.037*ridge(7*t-lat*33);
        c.lerp(cloud,sat(2.6*cover+.24-abs(lat-.38)*2.3)*.74);
        for(let l=0;l<3;l++)if(lat<peaks[l]){
          const g=ridge(a*6+1.6*lat+2*l), b=ridge(a*13-lat*.85);
          const slope=sat(.5+g+.4*b);
          c.copy(layers[l]).multiplyScalar(.8+.36*slope);
          if(l===0)c.lerp(snow,sat((lat-.255-.057*g+.037*b)*55)*(.31+.63*slope));
          c.lerp(haze,.38*exp(-max(0,lat)*12)/(1+l));
        }
      }
      const p=4*(j*w+i);
      rgba[p]=half(c.r);rgba[p+1]=half(c.g);rgba[p+2]=half(c.b);rgba[p+3]=half(1);
    }
  }
  const texture=new T.DataTexture(rgba,w,h,T.RGBAFormat,T.HalfFloatType);
  texture.mapping=T.EquirectangularReflectionMapping;
  texture.minFilter=texture.magFilter=T.LinearFilter;
  texture.needsUpdate=true;
  return texture;
}
