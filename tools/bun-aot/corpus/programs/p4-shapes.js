// class hierarchy with super calls and overridden methods
class Shape {
  constructor(name) { this.name = name; }
  area() { return 0; }
  describe() { return this.name + " " + this.area().toFixed(2); }
}
class Rect extends Shape {
  constructor(w, h) { super("rect"); this.w = w; this.h = h; }
  area() { return this.w * this.h; }
}
class Square extends Rect {
  constructor(s) { super(s, s); this.name = "square"; }
}
class Circle extends Shape {
  constructor(r) { super("circle"); this.r = r; }
  area() { return Math.PI * this.r * this.r; }
}
for (const s of [new Rect(2, 3), new Square(4), new Circle(1)]) console.log(s.describe());
