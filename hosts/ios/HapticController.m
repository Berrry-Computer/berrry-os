#import "HapticController.h"
#import <UIKit/UIKit.h>
#import <math.h>
@interface BerrryHapticController ()
@property(nonatomic,strong) CHHapticEngine *engine;
@property(nonatomic,strong) id<CHHapticPatternPlayer> player;
@property(nonatomic) NSUInteger generation;
@end
@implementation BerrryHapticController
+ (BOOL)supported { return CHHapticEngine.capabilitiesForHardware.supportsHaptics; }
+ (CHHapticPattern *)patternForTimings:(NSArray *)timings error:(NSError **)error {
    NSMutableArray *events = [NSMutableArray new];
    double elapsed = 0;
    BOOL valid = [timings isKindOfClass:NSArray.class] && timings.count > 0 && timings.count <= 64;
    if (valid) for (NSUInteger i=0;i<timings.count;i++) {
        id value = timings[i];
        if (![value isKindOfClass:NSNumber.class]) { valid = NO; break; }
        double duration = [value doubleValue] / 1000;
        if (!isfinite(duration) || duration < 0 || elapsed + duration > 10) { valid = NO; break; }
        if ((i % 2) && duration > 0) {
            CHHapticEventParameter *intensity = [[CHHapticEventParameter alloc] initWithParameterID:CHHapticEventParameterIDHapticIntensity value:1];
            CHHapticEvent *event = [[CHHapticEvent alloc] initWithEventType:CHHapticEventTypeHapticContinuous parameters:@[intensity] relativeTime:elapsed duration:duration];
            [events addObject:event];
        }
        elapsed += duration;
    }
    if (!valid || !events.count) {
        if (error) *error = [NSError errorWithDomain:@"BerrryHaptics" code:1 userInfo:@{NSLocalizedDescriptionKey:@"Expected wait/vibrate milliseconds, up to 64 entries and 10 seconds"}];
        return nil;
    }
    return [[CHHapticPattern alloc] initWithEvents:events parameters:@[] error:error];
}
- (instancetype)init {
    if ((self = [super init])) {
        [NSNotificationCenter.defaultCenter addObserver:self selector:@selector(stop) name:UIApplicationDidEnterBackgroundNotification object:nil];
    }
    return self;
}
- (void)dealloc {
    [NSNotificationCenter.defaultCenter removeObserver:self];
    _engine.stoppedHandler = nil; _engine.resetHandler = nil;
    [_player stopAtTime:CHHapticTimeImmediate error:nil];
    [_engine stopWithCompletionHandler:nil];
}
- (void)stop {
    self.generation++;
    CHHapticEngine *engine = self.engine;
    self.engine = nil;
    engine.stoppedHandler = nil; engine.resetHandler = nil;
    [self.player stopAtTime:CHHapticTimeImmediate error:nil]; self.player = nil;
    [engine stopWithCompletionHandler:nil];
}
- (BOOL)play:(NSArray *)timings {
    CHHapticPattern *pattern = [self.class patternForTimings:timings error:nil];
    if (!pattern || !self.class.supported || UIApplication.sharedApplication.applicationState != UIApplicationStateActive) return NO;
    [self stop];
    NSError *error = nil;
    // A private session avoids changing the music/recorder session category.
    self.engine = [[CHHapticEngine alloc] initWithAudioSession:nil error:&error];
    if (!self.engine) return NO;
    self.engine.playsHapticsOnly = YES; self.engine.autoShutdownEnabled = YES;
    NSUInteger generation = self.generation;
    __weak typeof(self) weak = self;
    void (^invalidated)(void) = ^{
        dispatch_async(dispatch_get_main_queue(), ^{
            typeof(self) owner = weak;
            if (owner && owner.generation == generation) [owner stop];
        });
    };
    self.engine.stoppedHandler = ^(CHHapticEngineStoppedReason reason) { invalidated(); };
    self.engine.resetHandler = invalidated;
    if (![self.engine startAndReturnError:&error]) { [self stop]; return NO; }
    self.player = [self.engine createPlayerWithPattern:pattern error:&error];
    if (!self.player || ![self.player startAtTime:CHHapticTimeImmediate error:&error]) { [self stop]; return NO; }
    return YES;
}
@end
