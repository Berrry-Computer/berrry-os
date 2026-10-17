#import "KeyboardInput.h"
@interface BerrryKeyboardInput ()
@property(nonatomic,strong) UIView *shortcutBar;
@property(nonatomic,strong) UIButton *controlButton;
@property(nonatomic) BOOL controlLatched;
@property(nonatomic,strong) UILabel *compositionLabel;
@property(nonatomic) NSUInteger compositionMutationDepth;
@end
@implementation BerrryKeyboardInput
- (instancetype)initWithFrame:(CGRect)frame {
    if ((self = [super initWithFrame:frame])) {
        self.backgroundColor = UIColor.clearColor;
        self.textColor = UIColor.clearColor;
        self.tintColor = UIColor.clearColor;
        self.scrollEnabled = NO;
        // Widget undo/clipboard actions live in our Edit menu. UIKit's default
        // assistant buttons would operate on the temporary composition buffer.
        self.inputAssistantItem.leadingBarButtonGroups = @[];
        self.inputAssistantItem.trailingBarButtonGroups = @[];
        self.autocorrectionType = UITextAutocorrectionTypeNo;
        self.autocapitalizationType = UITextAutocapitalizationTypeNone;
        self.accessibilityIdentifier = @"native_keyboard_input";
        UIStackView *bar = [[UIStackView alloc] initWithFrame:CGRectMake(0,0,320,44)];
        bar.axis = UILayoutConstraintAxisHorizontal; bar.distribution = UIStackViewDistributionFillEqually;
        bar.backgroundColor = UIColor.systemBackgroundColor;
        NSArray *titles = @[@"Esc",@"Tab",@"Ctrl",@"←",@"→",@"↑",@"↓"];
        NSArray *keys = @[@"Escape",@"Tab",@"Control",@"ArrowLeft",@"ArrowRight",@"ArrowUp",@"ArrowDown"];
        for (NSUInteger i=0;i<titles.count;i++) {
            UIButton *button = [UIButton buttonWithType:UIButtonTypeSystem];
            [button setTitle:titles[i] forState:UIControlStateNormal];
            button.accessibilityIdentifier = [@"native_key_" stringByAppendingString:keys[i]];
            button.tag = i;
            [button addTarget:self action:@selector(shortcut:) forControlEvents:UIControlEventTouchUpInside];
            [bar addArrangedSubview:button];
            if (i == 2) self.controlButton = button;
        }
        UIButton *edit = [UIButton buttonWithType:UIButtonTypeSystem];
        [edit setTitle:@"Edit" forState:UIControlStateNormal];
        edit.accessibilityIdentifier = @"native_key_Edit";
        __weak typeof(self) weak = self;
        NSMutableArray *actions = [NSMutableArray new];
        NSArray *labels = @[@"Undo", @"Redo", @"Select All", @"Copy", @"Cut", @"Paste"];
        NSArray *commands = @[@"undo", @"redo", @"selectall", @"copy", @"cut", @"paste"];
        for (NSUInteger i=0;i<labels.count;i++) {
            NSString *command = commands[i];
            [actions addObject:[UIAction actionWithTitle:labels[i] image:nil identifier:nil handler:^(UIAction *action) {
                [weak sendEditingCommand:command];
            }]];
        }
        edit.menu = [UIMenu menuWithTitle:@"" children:actions];
        edit.showsMenuAsPrimaryAction = YES;
        [bar addArrangedSubview:edit];
        UIView *accessory = [[UIView alloc] initWithFrame:CGRectMake(0,0,320,68)];
        accessory.backgroundColor = UIColor.systemBackgroundColor;
        self.compositionLabel = [[UILabel alloc] initWithFrame:CGRectMake(8,0,304,24)];
        self.compositionLabel.autoresizingMask = UIViewAutoresizingFlexibleWidth;
        self.compositionLabel.font = [UIFont systemFontOfSize:17];
        self.compositionLabel.accessibilityIdentifier = @"native_composition";
        [accessory addSubview:self.compositionLabel];
        bar.frame = CGRectMake(0,24,320,44);
        bar.autoresizingMask = UIViewAutoresizingFlexibleWidth;
        [accessory addSubview:bar];
        self.shortcutBar = accessory;
    }
    return self;
}
- (UIView *)inputAccessoryView { return self.shortcutBar; }
- (void)shortcut:(UIButton *)button {
    if (button.tag == 0 && self.markedTextRange) { [self cancelComposition]; return; }
    [self unmarkText];
    if (button.tag == 2) {
        self.controlLatched = !self.controlLatched;
        [self.controlButton setTitle:self.controlLatched ? @"Ctrl •" : @"Ctrl" forState:UIControlStateNormal];
        return;
    }
    NSArray *keys = @[@"Escape",@"Tab",@"Control",@"ArrowLeft",@"ArrowRight",@"ArrowUp",@"ArrowDown"];
    if (self.keyHandler) self.keyHandler(keys[button.tag], @"");
}
- (BOOL)resignFirstResponder {
    [self cancelComposition];
    self.controlLatched = NO;
    [self.controlButton setTitle:@"Ctrl" forState:UIControlStateNormal];
    return [super resignFirstResponder];
}
+ (NSString *)specialKeyForCode:(UIKeyboardHIDUsage)code characters:(NSString *)characters modifiers:(UIKeyModifierFlags)modifiers {
    if ((modifiers & UIKeyModifierCommand) && characters.length == 1) {
        if ([characters.lowercaseString isEqual:@"z"]) return (modifiers & UIKeyModifierShift) ? @"redo" : @"undo";
        NSDictionary *commands = @{@"a":@"selectall", @"c":@"copy", @"x":@"cut", @"v":@"paste"};
        NSString *command = commands[characters.lowercaseString];
        if (command) return command;
    }
    if ((modifiers & UIKeyModifierControl) && characters.length == 1) {
        unichar letter = [characters.lowercaseString characterAtIndex:0];
        if (letter >= 'a' && letter <= 'z') return [@"ctrl-" stringByAppendingString:characters.lowercaseString];
    }
    if (modifiers & UIKeyModifierShift) {
        switch (code) {
            case UIKeyboardHIDUsageKeyboardUpArrow: return @"selectup";
            case UIKeyboardHIDUsageKeyboardDownArrow: return @"selectdown";
            case UIKeyboardHIDUsageKeyboardLeftArrow: return @"selectleft";
            case UIKeyboardHIDUsageKeyboardRightArrow: return @"selectright";
            case UIKeyboardHIDUsageKeyboardHome: return @"selecthome";
            case UIKeyboardHIDUsageKeyboardEnd: return @"selectend";
            default: break;
        }
    }
    switch (code) {
        case UIKeyboardHIDUsageKeyboardEscape: return @"Escape";
        case UIKeyboardHIDUsageKeyboardReturnOrEnter: return @"Enter";
        case UIKeyboardHIDUsageKeypadEnter: return @"Enter";
        case UIKeyboardHIDUsageKeyboardDeleteOrBackspace: return @"Backspace";
        case UIKeyboardHIDUsageKeyboardDeleteForward: return @"delete";
        case UIKeyboardHIDUsageKeyboardTab: return @"Tab";
        case UIKeyboardHIDUsageKeyboardLeftArrow: return @"ArrowLeft";
        case UIKeyboardHIDUsageKeyboardRightArrow: return @"ArrowRight";
        case UIKeyboardHIDUsageKeyboardUpArrow: return @"ArrowUp";
        case UIKeyboardHIDUsageKeyboardDownArrow: return @"ArrowDown";
        case UIKeyboardHIDUsageKeyboardHome: return @"home";
        case UIKeyboardHIDUsageKeyboardEnd: return @"end";
        case UIKeyboardHIDUsageKeyboardPageUp: return @"pageup";
        case UIKeyboardHIDUsageKeyboardPageDown: return @"pagedown";
        default: return nil;
    }
}
- (void)pressesBegan:(NSSet<UIPress *> *)presses withEvent:(UIPressesEvent *)event {
    if (self.markedTextRange) { [super pressesBegan:presses withEvent:event]; return; }
    NSMutableSet *unhandled = [presses mutableCopy];
    for (UIPress *press in presses) {
        UIKey *key = press.key;
        if (!key) continue;
        NSString *name = [self.class specialKeyForCode:key.keyCode characters:key.charactersIgnoringModifiers modifiers:key.modifierFlags];
        if (name && self.keyHandler) {
            self.keyHandler(name, @"");
            [unhandled removeObject:press];
        }
    }
    if (unhandled.count) [super pressesBegan:unhandled withEvent:event];
}
- (BOOL)canPerformAction:(SEL)action withSender:(id)sender {
    if (action == @selector(copy:) || action == @selector(cut:) || action == @selector(paste:) || action == @selector(selectAll:)) return self.keyHandler != nil;
    return [super canPerformAction:action withSender:sender];
}
- (void)sendEditingCommand:(NSString *)command {
    [self unmarkText];
    if (self.keyHandler) self.keyHandler(command, @"");
}
- (void)copy:(id)sender { [self sendEditingCommand:@"copy"]; }
- (void)cut:(id)sender { [self sendEditingCommand:@"cut"]; }
- (void)paste:(id)sender { [self sendEditingCommand:@"paste"]; }
- (void)selectAll:(id)sender { [self sendEditingCommand:@"selectall"]; }
- (BOOL)canBecomeFirstResponder { return YES; }
- (BOOL)hasText { return YES; } // Text lives in the widget, including after reopening.
- (void)emitCommittedText:(NSString *)text {
    if (!self.keyHandler) return;
    [text enumerateSubstringsInRange:NSMakeRange(0,text.length) options:NSStringEnumerationByComposedCharacterSequences usingBlock:^(NSString *part, NSRange range, NSRange enclosing, BOOL *stop) {
        if (self.controlLatched) {
            self.controlLatched = NO;
            [self.controlButton setTitle:@"Ctrl" forState:UIControlStateNormal];
            self.keyHandler([@"ctrl-" stringByAppendingString:part.lowercaseString], @"");
        }
        else if ([part isEqual:@"\n"] || [part isEqual:@"\r"] || [part isEqual:@"\r\n"]) self.keyHandler(@"Enter", @"");
        else if (self.keyHandler) self.keyHandler(part, part);
    }];
}
// The native buffer contains only the current composition. Widget text stays
// in the widget: do not replay it or expose it to UIKit as an editable mirror.
- (void)finishCompositionMutation {
    if (self.compositionMutationDepth) return;
    self.compositionLabel.text = self.markedTextRange ? self.text : @"";
    if (!self.markedTextRange && self.text.length) {
        NSString *committed = [self.text copy];
        self.compositionMutationDepth++;
        self.text = @"";
        self.compositionMutationDepth--;
        [self emitCommittedText:committed];
    }
}
- (void)cancelComposition {
    self.compositionMutationDepth++;
    self.text = @"";
    [super unmarkText];
    self.compositionMutationDepth--;
    self.compositionLabel.text = @"";
}
- (void)setMarkedText:(NSString *)text selectedRange:(NSRange)range {
    self.compositionMutationDepth++;
    [super setMarkedText:text selectedRange:range];
    self.compositionMutationDepth--;
    [self finishCompositionMutation];
}
- (void)setAttributedMarkedText:(NSAttributedString *)text selectedRange:(NSRange)range {
    [self setMarkedText:text.string selectedRange:range];
}
- (void)unmarkText {
    self.compositionMutationDepth++;
    [super unmarkText];
    self.compositionMutationDepth--;
    [self finishCompositionMutation];
}
- (void)replaceRange:(UITextRange *)range withText:(NSString *)text {
    self.compositionMutationDepth++;
    [super replaceRange:range withText:text];
    self.compositionMutationDepth--;
    [self finishCompositionMutation];
}
- (void)insertText:(NSString *)text {
    if (self.markedTextRange || self.compositionMutationDepth) {
        self.compositionMutationDepth++;
        [super insertText:text];
        self.compositionMutationDepth--;
        [self finishCompositionMutation];
    } else [self emitCommittedText:text];
}
- (void)deleteBackward {
    if (self.markedTextRange || self.compositionMutationDepth) {
        self.compositionMutationDepth++;
        [super deleteBackward];
        self.compositionMutationDepth--;
        [self finishCompositionMutation];
    } else if (self.keyHandler) self.keyHandler(@"Backspace", @"");
}
- (void)showMode:(NSString *)mode {
    UIKeyboardType type = UIKeyboardTypeDefault;
    if ([mode isEqual:@"number"] || [mode isEqual:@"numeric"]) type = UIKeyboardTypeNumbersAndPunctuation;
    else if ([mode isEqual:@"email"]) type = UIKeyboardTypeEmailAddress;
    else if ([mode isEqual:@"url"]) type = UIKeyboardTypeURL;
    else if ([mode isEqual:@"phone"]) type = UIKeyboardTypePhonePad;
    if (type != self.keyboardType) { self.keyboardType = type; if (self.isFirstResponder) [self reloadInputViews]; }
    if (!self.isFirstResponder) [self becomeFirstResponder];
}
@end
